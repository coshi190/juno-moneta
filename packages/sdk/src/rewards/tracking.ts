import { concat, type Address, type Hex } from 'viem'

const JUNOSWAP_CALLDATA_MARKER = '0x6a756e6f' as const

export const DEFAULT_REFERRER: Address = '0x0000000000000000000000000000000000000000'

export function appendTrackingTag(data: Hex, referrer: Address | null): Hex {
    return concat([data, JUNOSWAP_CALLDATA_MARKER, referrer ?? DEFAULT_REFERRER])
}
