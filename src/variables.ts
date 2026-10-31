import type { CompanionVariableDefinitions } from '@companion-module/base'
import type Cbs350Instance from './main.js'
import { portVlan } from './profiles.js'
import type { Port } from './switch.js'

// Variables defined for each port (port_<n>_<key>) and for the selected port (selected_port_<key>)
const PORT_VARIABLES = {
	name: 'name',
	alias: 'description',
	status: 'link (Up/Down)',
	enabled: 'enabled (Yes/No)',
	speed: 'link speed (1G/100M/10M)',
	mode: 'mode (access/trunk)',
	vlan: 'VLAN (native VLAN for trunks)',
	vlan_name: 'VLAN name',
	summary: 'summary (access VLAN or "T native")',
	poe: 'PoE state (delivering/searching/fault/off)',
	poe_power: 'PoE power',
	neighbor: 'LLDP neighbor',
	neighbor_port: 'LLDP neighbor port',
} as const satisfies Record<string, string>

type PortKey = keyof typeof PORT_VARIABLES
const PORT_KEYS = Object.keys(PORT_VARIABLES) as PortKey[]
type PortValues = Record<PortKey, string | number>

// Port and profile variable ids depend on the switch and the slots, hence the id patterns
export type VariablesSchema = {
	model_name: string
	system_name: string
	port_count: number
	unsaved_changes: string
	last_save: string
	current_profile: string
	selected_port_id: number | ''
	selected_profile: number | ''
	selected_profile_name: string
	[portId: `port_${number}_${PortKey}`]: string | number
	[profileId: `profile_${number}` | `profile_${number}_name`]: string
} & { [K in PortKey as `selected_port_${K}`]: string | number }

export function UpdateVariableDefinitions(self: Cbs350Instance): void {
	const variables: Partial<CompanionVariableDefinitions<VariablesSchema>> = {
		model_name: { name: 'Model name' },
		system_name: { name: 'System name' },
		port_count: { name: 'Port count' },
		unsaved_changes: { name: 'Unsaved changes (Yes/No)' },
		last_save: { name: 'Last config save time' },
		current_profile: { name: 'Current port layout (profile syntax)' },
		selected_port_id: { name: 'Selected port ID' },
		selected_profile: { name: 'Selected profile slot' },
		selected_profile_name: { name: 'Selected profile name' },
	}
	for (const key of PORT_KEYS) {
		variables[`selected_port_${key}`] = { name: `Selected port ${PORT_VARIABLES[key]}` }
	}
	for (const port of self.state.ports.values()) {
		for (const key of PORT_KEYS) {
			variables[`port_${port.id}_${key}`] = { name: `${port.label} ${PORT_VARIABLES[key]}` }
		}
	}
	for (const slot of self.profileSlots()) {
		variables[`profile_${slot}_name`] = { name: `Profile ${slot} name` }
		variables[`profile_${slot}`] = { name: `Profile ${slot} content` }
	}
	// Complete: the selected_port_<key> variables are added by the loop above
	self.setVariableDefinitions(variables as CompanionVariableDefinitions<VariablesSchema>)
}

// Short text for buttons: "1013" for an access port, "T 1" for a trunk with native VLAN 1
export function portSummary(port: Port): string {
	return port.mode === 'trunk' ? `T ${port.nativeVlan}` : String(port.accessVlan)
}

function portValues(self: Cbs350Instance, port: Port | undefined): PortValues {
	if (!port) return Object.fromEntries(PORT_KEYS.map((key) => [key, key === 'name' ? 'None' : ''])) as PortValues
	const vlan = portVlan(port)
	return {
		name: port.label,
		alias: port.description,
		status: port.linkUp ? 'Up' : 'Down',
		enabled: port.enabled ? 'Yes' : 'No',
		speed: !port.linkUp ? '' : port.speedMbps >= 1000 ? `${port.speedMbps / 1000}G` : `${port.speedMbps}M`,
		mode: port.mode,
		vlan,
		vlan_name: self.state.vlans.get(vlan)?.name ?? '',
		summary: portSummary(port),
		poe: !port.poe ? '' : port.poe.enabled ? port.poe.status : 'off',
		poe_power: port.poe ? `${(port.poe.powerMw / 1000).toFixed(1)} W` : '',
		neighbor: port.neighbor,
		neighbor_port: port.neighborPort,
	}
}

export function getVariableValues(self: Cbs350Instance): Partial<VariablesSchema> {
	const values: Partial<VariablesSchema> = {
		model_name: self.state.model,
		system_name: self.state.systemName,
		port_count: self.state.ports.size,
		unsaved_changes: self.unsavedChanges ? 'Yes' : 'No',
		last_save: self.lastSave,
		current_profile: self.currentProfile,
		selected_port_id: self.selectedPortId ?? '',
		selected_profile: self.selectedProfile ?? '',
		selected_profile_name: self.selectedProfile === null ? 'None' : self.profileName(self.selectedProfile),
	}
	const selectedPortValues = portValues(self, self.selectedPort)
	for (const key of PORT_KEYS) {
		values[`selected_port_${key}`] = selectedPortValues[key]
	}
	for (const port of self.state.ports.values()) {
		const portValuesOfPort = portValues(self, port)
		for (const key of PORT_KEYS) {
			values[`port_${port.id}_${key}`] = portValuesOfPort[key]
		}
	}
	for (const slot of self.profileSlots()) {
		values[`profile_${slot}_name`] = self.profileName(slot)
		values[`profile_${slot}`] = self.profileText(slot)
	}
	return values
}
