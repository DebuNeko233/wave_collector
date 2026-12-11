export type ChannelRole = 'xChannel' | 'yChannel' | 'ttlChannel'
export type ChannelMapping = Record<ChannelRole, number>

/** Select any recorded channel. If another active role owns it, swap atomically. */
export function selectMappedChannel(current: ChannelMapping, role: ChannelRole,
  selected: unknown, available: readonly number[], injector: boolean): ChannelMapping | null {
  const roles: ChannelRole[] = injector ? ['xChannel','yChannel','ttlChannel'] : ['xChannel','yChannel']
  if (!roles.includes(role) || typeof selected !== 'number' || !Number.isInteger(selected) ||
      !available.includes(selected)) return null
  const original = roles.map(r => current[r])
  if (original.some(ch => !available.includes(ch)) || new Set(original).size !== roles.length) return null
  const next: ChannelMapping = { xChannel: current.xChannel, yChannel: current.yChannel, ttlChannel: current.ttlChannel }
  const owner = roles.find(r => r !== role && current[r] === selected)
  if (owner) next[owner] = current[role]
  next[role] = selected
  return next
}
