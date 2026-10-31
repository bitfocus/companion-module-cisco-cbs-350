import { InstanceBase, InstanceStatus, type SomeCompanionConfigField } from '@companion-module/base'
import { UpdateActions, type ActionsSchema } from './actions.js'
import { GetConfigFields, parseProtectedPorts, PROFILE_SLOTS, type ModuleConfig, type ModuleSecrets } from './config.js'
import { UpdateFeedbacks, type FeedbacksSchema } from './feedbacks.js'
import { UpdatePresets } from './presets.js'
import { entryMatches, formatProfile, parseProfile } from './profiles.js'
import { isWriteAccessError } from './snmp.js'
import { SwitchClient, type Port, type SwitchState } from './switch.js'
import { UpgradeScripts } from './upgrades.js'
import { getVariableValues, UpdateVariableDefinitions, type VariablesSchema } from './variables.js'

export type ModuleSchema = {
	config: ModuleConfig
	secrets: ModuleSecrets
	actions: ActionsSchema
	feedbacks: FeedbacksSchema
	variables: VariablesSchema
}

export { UpgradeScripts }

// A port switched off by a reset, waiting to be switched back on
type PendingRestore = {
	timer: NodeJS.Timeout
	// Sends the restore command (once) and resolves when it is done
	restore: () => Promise<void>
	// Drops it without sending anything: the port was set explicitly meanwhile
	cancel: () => void
}
type RestoreKind = 'poe' | 'link'

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e))

const EMPTY_STATE: SwitchState = { model: '', systemName: '', ports: new Map(), vlans: new Map() }

export default class Cbs350Instance extends InstanceBase<ModuleSchema> {
	config!: ModuleConfig // Set in init()
	#secrets!: ModuleSecrets // Set in init()

	state: SwitchState = EMPTY_STATE
	selectedPortId: number | null = null
	selectedProfile: number | null = null
	// True when the running-config was changed by this module and not saved yet
	unsavedChanges = false
	lastSave = ''

	#client: SwitchClient | null = null
	#pollTimer: NodeJS.Timeout | null = null
	#runningPoll: Promise<void> | null = null
	#queuedPoll: Promise<void> | null = null
	// Keyed by "<port id>:<kind>", at most one reset of each kind per port
	#pendingRestores = new Map<string, PendingRestore>()
	// Set when the switch refused a write (read-only community?), until a write succeeds
	#writeError: string | null = null
	// Detects when the port/VLAN lists change, to rebuild the definitions only then
	#definitionsSignature = ''

	constructor(internal: unknown) {
		super(internal)
	}

	async init(config: ModuleConfig, _isFirstInit: boolean, secrets: ModuleSecrets): Promise<void> {
		this.config = config
		this.#secrets = secrets
		this.updateDefinitions(true)
		this.connect()
	}

	async destroy(): Promise<void> {
		await this.disconnect()
	}

	async configUpdated(config: ModuleConfig, secrets: ModuleSecrets): Promise<void> {
		const previous = this.config
		const previousSecrets = this.#secrets
		this.config = config
		this.#secrets = secrets
		this.updateDefinitions(true) // dropdowns show the profile names
		// Storing or renaming a profile saves the config too: only reconnect when the connection changed
		if (
			config.host !== previous.host ||
			secrets.community !== previousSecrets.community ||
			config.pollInterval !== previous.pollInterval ||
			!this.#client
		) {
			this.connect()
		} else {
			this.updateVariables()
			this.checkAllFeedbacks()
		}
	}

	getConfigFields(): SomeCompanionConfigField[] {
		return GetConfigFields()
	}

	// ---------------------------------------------------------------- Connection and polling

	// Switches back on the ports of resets in progress before closing the session
	async disconnect(): Promise<void> {
		if (this.#pollTimer) clearInterval(this.#pollTimer)
		this.#pollTimer = null
		const client = this.#client
		this.#client = null
		if (!client) return
		await Promise.all([...this.#pendingRestores.values()].map(async (pending) => pending.restore()))
		client.close()
	}

	connect(): void {
		void this.disconnect()
		this.#writeError = null

		if (!this.config.host) {
			this.updateStatus(InstanceStatus.BadConfig, 'Missing switch IP')
			return
		}

		this.updateStatus(InstanceStatus.Connecting)
		this.#client = new SwitchClient(this.config.host, this.#secrets.community)
		this.#client.onError((e) => this.log('error', `SNMP session error: ${e.message}`))

		void this.poll()
		this.#pollTimer = setInterval(() => {
			if (!this.#runningPoll) void this.poll()
		}, this.config.pollInterval || 10000)
	}

	// Resolves once the switch has been read entirely after this call, so awaiting it after
	// a change always gives fresh values (a poll already running may have read stale ones)
	async poll(): Promise<void> {
		if (!this.#runningPoll) {
			this.#runningPoll = this.#readSwitch().finally(() => {
				this.#runningPoll = null
			})
			return this.#runningPoll
		}
		this.#queuedPoll ??= this.#runningPoll.then(async () => {
			this.#queuedPoll = null
			return this.poll()
		})
		return this.#queuedPoll
	}

	async #readSwitch(): Promise<void> {
		const client = this.#client
		if (!client) return
		try {
			const state = await client.readState()
			if (client !== this.#client) return // disconnected meanwhile
			this.state = state
			this.updateStatus(this.#writeError ? InstanceStatus.UnknownWarning : InstanceStatus.Ok, this.#writeError)
			this.updateDefinitions()
			this.updateVariables()
			this.checkAllFeedbacks()
		} catch (e) {
			if (client !== this.#client) return
			const message = errorMessage(e)
			this.log('error', `Polling failed: ${message}`)
			this.updateStatus(InstanceStatus.ConnectionFailure, message)
		}
	}

	// ---------------------------------------------------------------- Port changes

	get protectedPorts(): Set<number> {
		return parseProtectedPorts(this.config)
	}

	get selectedPort(): Port | undefined {
		return this.selectedPortId === null ? undefined : this.state.ports.get(this.selectedPortId)
	}

	selectPort(portId: number): void {
		this.selectedPortId = portId
		this.updateVariables()
		this.checkAllFeedbacks()
	}

	// Returns the port if it exists and is not protected, logs the reason otherwise
	#writablePort(portId: number): Port | undefined {
		const port = this.state.ports.get(portId)
		if (!port) {
			this.log('warn', `Port ${portId} unknown`)
			return undefined
		}
		if (this.protectedPorts.has(portId)) {
			this.log('warn', `${port.label} is protected (module config), not modified`)
			return undefined
		}
		return port
	}

	#vlanExists(vlan: number): boolean {
		// The switch silently accepts nonexistent VLANs, which leaves the port inactive
		if (this.state.vlans.has(vlan)) return true
		this.log('warn', `VLAN ${vlan} does not exist on the switch`)
		return false
	}

	// Logs a failed write, and shows it in the connection status when the switch refused it
	#writeFailed(description: string, e: unknown): void {
		this.log('error', `${description}: ${errorMessage(e)}`)
		if (isWriteAccessError(e)) {
			this.#writeError = 'Write refused by the switch: is the community Read-Write?'
			this.updateStatus(InstanceStatus.UnknownWarning, this.#writeError)
		}
	}

	#writeSucceeded(): void {
		if (!this.#writeError) return
		this.#writeError = null
		this.updateStatus(InstanceStatus.Ok)
	}

	// Switches a port back on (PoE, link) after a delay; resolves false if cancelled by an explicit
	// change of the port meanwhile. If the session is closed meanwhile (connection disabled or
	// edited), disconnect() does it right away so the port is not left off
	async #restoreAfter(
		port: Port,
		kind: RestoreKind,
		client: SwitchClient,
		ms: number,
		restore: (client: SwitchClient) => Promise<void>,
	): Promise<boolean> {
		const key = `${port.id}:${kind}`
		// Two resets started at the same time: the last one restores the port
		this.#pendingRestores.get(key)?.cancel()
		return new Promise((resolve, reject) => {
			const take = () => {
				if (this.#pendingRestores.get(key) !== pending) return false
				this.#pendingRestores.delete(key)
				clearTimeout(pending.timer)
				return true
			}
			const pending: PendingRestore = {
				timer: setTimeout(() => void pending.restore(), ms),
				restore: async () => {
					if (take()) await restore(client).then(() => resolve(true), reject)
				},
				cancel: () => {
					if (take()) resolve(false)
				},
			}
			this.#pendingRestores.set(key, pending)
		})
	}

	#restorePending(port: Port, kind: RestoreKind): boolean {
		return this.#pendingRestores.has(`${port.id}:${kind}`)
	}

	// A successful explicit change wins over the end of a reset in progress; called only after
	// the write succeeded, so a failed write still leaves the reset to switch the port back on
	#cancelRestore(port: Port, kind: RestoreKind): void {
		this.#pendingRestores.get(`${port.id}:${kind}`)?.cancel()
	}

	// Updates the cached state right after a write: the refresh poll takes a moment, and a
	// quick second press of a Toggle button must see the new value
	#updateCachedPort(portId: number, update: (port: Port) => void): void {
		const port = this.state.ports.get(portId)
		if (port) update(port)
	}

	// Runs a configuration change; returns false (and logs) on failure
	async #change(port: Port, description: string, write: (client: SwitchClient) => Promise<void>): Promise<boolean> {
		const client = this.#client
		if (!client) return false
		try {
			await write(client)
			this.log('info', `${port.label}: ${description}`)
			this.unsavedChanges = true
			this.#writeSucceeded()
			return true
		} catch (e) {
			this.#writeFailed(`${port.label}: failed to set ${description}`, e)
			return false
		}
	}

	// Saves if requested or configured, then refreshes the state from the switch
	async #afterChange(save = false): Promise<void> {
		if (save || this.config.saveOnChange) await this.saveSwitchConfig()
		await this.poll()
	}

	// Access mode on the given VLAN; without vlan, keeps the port's previous access VLAN
	async setPortAccess(portId: number, vlan: number | undefined, resetLink: boolean): Promise<void> {
		const port = this.#writablePort(portId)
		if (!port) return
		const targetVlan = vlan ?? (port.accessVlan || 1)
		if (!this.#vlanExists(targetVlan)) return

		if (await this.#change(port, `access VLAN ${targetVlan}`, async (c) => c.setAccess(port, targetVlan))) {
			if (resetLink) await this.resetPortLink(portId)
			await this.#afterChange()
		}
	}

	async setPortTrunk(portId: number, nativeVlan: number, resetLink: boolean): Promise<void> {
		const port = this.#writablePort(portId)
		if (!port || !this.#vlanExists(nativeVlan)) return

		if (await this.#change(port, `trunk, native VLAN ${nativeVlan}`, async (c) => c.setTrunk(port, nativeVlan))) {
			if (resetLink) await this.resetPortLink(portId)
			await this.#afterChange()
		}
	}

	async setPortEnabled(portId: number, state: 'enable' | 'disable' | 'toggle'): Promise<void> {
		const port = this.#writablePort(portId)
		if (!port) return
		const enable = state === 'toggle' ? !port.enabled : state === 'enable'

		if (await this.#change(port, enable ? 'enabled' : 'disabled (shutdown)', async (c) => c.setEnabled(port, enable))) {
			this.#cancelRestore(port, 'link')
			this.#updateCachedPort(portId, (p) => (p.enabled = enable))
			await this.#afterChange()
		}
	}

	async setPortDescription(portId: number, description: string): Promise<void> {
		const port = this.#writablePort(portId)
		if (!port) return

		if (await this.#change(port, `description "${description}"`, async (c) => c.setDescription(port, description))) {
			await this.#afterChange()
		}
	}

	#poePort(portId: number): (Port & { poe: NonNullable<Port['poe']> }) | undefined {
		const port = this.#writablePort(portId)
		if (!port) return undefined
		if (!port.poe) {
			this.log('warn', `${port.label} has no PoE`)
			return undefined
		}
		return port as Port & { poe: NonNullable<Port['poe']> }
	}

	async setPortPoe(portId: number, state: 'on' | 'off' | 'toggle'): Promise<void> {
		const port = this.#poePort(portId)
		if (!port) return
		const enable = state === 'toggle' ? !port.poe.enabled : state === 'on'

		if (await this.#change(port, enable ? 'PoE on' : 'PoE off', async (c) => c.setPoe(port, enable))) {
			this.#cancelRestore(port, 'poe')
			this.#updateCachedPort(portId, (p) => p.poe && (p.poe.enabled = enable))
			await this.#afterChange()
		}
	}

	// Power-cycles the connected device; the configuration is unchanged at the end
	async resetPortPoe(portId: number, offSeconds: number): Promise<void> {
		const port = this.#poePort(portId)
		const client = this.#client
		if (!port || !client) return
		if (this.#restorePending(port, 'poe')) {
			this.log('warn', `${port.label}: PoE reset already in progress`)
			return
		}
		if (!port.poe.enabled) {
			this.log('warn', `${port.label}: PoE is off, nothing to reset`)
			return
		}
		try {
			await client.setPoe(port, false)
		} catch (e) {
			this.#writeFailed(`${port.label}: PoE reset failed`, e)
			return
		}
		this.log('info', `${port.label}: PoE off for ${offSeconds}s`)
		this.#updateCachedPort(portId, (p) => p.poe && (p.poe.enabled = false))
		void this.poll()
		try {
			if (await this.#restoreAfter(port, 'poe', client, offSeconds * 1000, async (c) => c.setPoe(port, true))) {
				this.log('info', `${port.label}: PoE back on`)
			} else {
				this.log('info', `${port.label}: PoE reset cancelled, PoE set explicitly meanwhile`)
			}
		} catch (e) {
			this.#writeFailed(`${port.label}: PoE left off, failed to switch it back on`, e)
		}
		await this.poll()
	}

	// Shut / no shut: renews the link (and the device DHCP lease) without changing the configuration
	async resetPortLink(portId: number): Promise<void> {
		const port = this.#writablePort(portId)
		const client = this.#client
		if (!port || !client) return
		if (this.#restorePending(port, 'link')) {
			this.log('warn', `${port.label}: link reset already in progress`)
			return
		}
		if (!port.enabled) {
			this.log('warn', `${port.label} is disabled, link not reset`)
			return
		}
		try {
			await client.setEnabled(port, false)
		} catch (e) {
			this.#writeFailed(`${port.label}: link reset failed`, e)
			return
		}
		this.#updateCachedPort(portId, (p) => (p.enabled = false))
		try {
			if (await this.#restoreAfter(port, 'link', client, 3000, async (c) => c.setEnabled(port, true))) {
				this.log('info', `${port.label}: link reset`)
			} else {
				this.log('info', `${port.label}: link reset cancelled, port set explicitly meanwhile`)
			}
		} catch (e) {
			this.#writeFailed(`${port.label}: port left disabled, failed to enable it back`, e)
		}
		await this.poll()
	}

	// Equivalent of "copy running-config startup-config" (write memory)
	async saveSwitchConfig(): Promise<void> {
		const client = this.#client
		if (!client) return
		try {
			await client.saveConfig()
			this.unsavedChanges = false
			this.lastSave = new Date().toLocaleTimeString()
			this.log('info', 'Running-config saved to startup-config')
			this.#writeSucceeded()
		} catch (e) {
			this.#writeFailed('Failed to save config', e)
		}
		this.updateVariables()
		this.checkFeedbacks('unsaved_changes')
	}

	// ---------------------------------------------------------------- Profiles

	profileName(slot: number): string {
		return this.config[`profile_${slot}_name`] || `Profile ${slot}`
	}

	profileText(slot: number): string {
		return this.config[`profile_${slot}`] ?? ''
	}

	// Current layout of the non-protected ports, in profile syntax
	get currentProfile(): string {
		const protectedPorts = this.protectedPorts
		return formatProfile([...this.state.ports.values()].filter((p) => !protectedPorts.has(p.id)))
	}

	isProfileActive(text: string): boolean {
		const { entries, errors } = parseProfile(text)
		return (
			entries.length > 0 && errors.length === 0 && entries.every((e) => entryMatches(e, this.state.ports.get(e.portId)))
		)
	}

	selectProfile(slot: number): void {
		this.selectedProfile = slot
		this.updateVariables()
		this.checkFeedbacks('profile_selected', 'selected_profile_active')
	}

	// Validates the whole profile first so it is never applied partially because of a typo
	async applyProfile(text: string, save: boolean): Promise<void> {
		const { entries, errors } = parseProfile(text)
		for (const entry of entries) {
			if (!this.state.ports.has(entry.portId)) errors.push(`port ${entry.portId} unknown`)
			else if (this.protectedPorts.has(entry.portId)) errors.push(`port ${entry.portId} is protected`)
			if (!this.state.vlans.has(entry.vlan)) errors.push(`VLAN ${entry.vlan} does not exist`)
		}
		if (entries.length === 0 && errors.length === 0) errors.push('profile is empty')
		if (errors.length > 0) {
			this.log('warn', `Profile not applied: ${errors.join('; ')}`)
			return
		}

		let changed = 0
		let failed = 0
		for (const entry of entries) {
			const port = this.state.ports.get(entry.portId)
			if (!port || entryMatches(entry, port)) continue
			const ok =
				entry.mode === 'trunk'
					? await this.#change(port, `trunk, native VLAN ${entry.vlan}`, async (c) => c.setTrunk(port, entry.vlan))
					: await this.#change(port, `access VLAN ${entry.vlan}`, async (c) => c.setAccess(port, entry.vlan))
			if (ok) changed++
			else failed++
		}
		const summary = `${changed} port(s) changed, ${entries.length - changed - failed} already set`
		if (failed > 0) this.log('warn', `Profile partially applied: ${summary}, ${failed} failed`)
		else this.log('info', `Profile applied: ${summary}`)
		if (changed > 0 || (save && this.unsavedChanges)) await this.#afterChange(save)
	}

	async recallProfile(slot: number, save: boolean): Promise<void> {
		const text = this.profileText(slot)
		if (!text) {
			this.log('warn', `${this.profileName(slot)} is empty`)
			return
		}
		await this.applyProfile(text, save)
	}

	storeProfile(slot: number): void {
		const profile = this.currentProfile
		if (!profile) {
			const reason = this.state.ports.size === 0 ? 'Switch state unknown' : 'No access/trunk port to store'
			this.log('warn', `${reason}, profile not stored`)
			return
		}
		this.config = { ...this.config, [`profile_${slot}`]: profile }
		this.saveConfig(this.config, undefined)
		this.log('info', `${this.profileName(slot)} stored: ${profile}`)
		this.updateVariables()
		this.checkFeedbacks('profile_slot_active', 'selected_profile_active')
	}

	renameProfile(slot: number, name: string): void {
		const newName = name.trim()
		if (!newName) {
			this.log('warn', 'Empty profile name, not renamed')
			return
		}
		this.config = { ...this.config, [`profile_${slot}_name`]: newName }
		this.saveConfig(this.config, undefined)
		this.log('info', `Profile ${slot} renamed to "${newName}"`)
		this.updateDefinitions(true) // dropdowns show the profile names
		this.updateVariables()
	}

	// ---------------------------------------------------------------- Definitions and variables

	updateVariables(): void {
		this.setVariableValues(getVariableValues(this))
	}

	// Rebuilds the definitions when forced or when the port/VLAN lists changed,
	// so dropdowns and presets follow the switch without resetting them on every poll
	updateDefinitions(force = false): void {
		const signature = JSON.stringify([
			[...this.state.ports.values()].map((p) => [p.id, p.label, p.description, p.poe !== undefined]),
			[...this.state.vlans.values()].map((v) => [v.id, v.name]),
		])
		if (!force && signature === this.#definitionsSignature) return
		this.#definitionsSignature = signature

		UpdateActions(this)
		UpdateFeedbacks(this)
		UpdateVariableDefinitions(this)
		UpdatePresets(this)
	}

	profileSlots(): number[] {
		return Array.from({ length: PROFILE_SLOTS }, (_, i) => i + 1)
	}
}
