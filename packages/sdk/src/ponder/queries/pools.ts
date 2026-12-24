import type { PonderClient } from '../client.js'
import type {
    NativeUsdPrice,
    V3Pool,
    V3PoolDayVolume,
    V3PoolState,
    V3Token,
    V3TokenSnapshot,
} from '../entities.js'
import { getWrappedNativeAddress } from '../../configs/chains.js'
import { fetchAllRows, type Items, type Row } from './internal.js'

const MAX_TOKEN_USD_PRICE = 1e12

const POOL_FIELDS = ['address', 'token0', 'token1', 'fee', 'tickSpacing', 'protocol'] as const
const TOKEN_FIELDS = ['id', 'chainId', 'address', 'symbol', 'name', 'decimals'] as const
const DAY_VOLUME_FIELDS = ['poolAddress', 'dayTimestamp', 'volumeUsd'] as const
const POOL_STATE_FIELDS = [
    'poolAddress',
    'reserve0',
    'reserve1',
    'sqrtPriceX96',
    'tick',
    'liquidity',
] as const
const TOKEN_PRICE_FIELDS = ['tokenAddr', 'lastPriceNative'] as const

type V3TokenPriceRow = Row<V3TokenSnapshot, typeof TOKEN_PRICE_FIELDS>
export type V3PoolRow = Row<V3Pool, typeof POOL_FIELDS>
export type V3TokenRow = Row<V3Token, typeof TOKEN_FIELDS> &
    Partial<Omit<V3TokenPriceRow, 'tokenAddr'> & { lastPriceUsd: string | null }>
export type V3PoolDayVolumeRow = Row<V3PoolDayVolume, typeof DAY_VOLUME_FIELDS>
export type V3PoolStateRow = Row<V3PoolState, typeof POOL_STATE_FIELDS>

export interface V3PoolFilter {
    chainId: number
    protocol?: string
    addresses?: string[]
}

export interface V3PoolStateFilter {
    chainId: number
    poolAddresses?: string[]
}

export interface V3PoolDayVolumeFilter {
    chainId: number
    poolAddresses?: string[]
    since?: number
}

const validUsd = (v: number | null): number | null =>
    v !== null && Number.isFinite(v) && v > 0 && v <= MAX_TOKEN_USD_PRICE ? v : null

export function fetchV3Pools(
    client: PonderClient,
    { chainId, protocol, addresses }: V3PoolFilter
): Promise<V3PoolRow[]> {
    if (addresses?.length === 0) return Promise.resolve([])
    const where = {
        chainId,
        protocol: protocol || undefined,
        address_in: addresses?.map((a) => a.toLowerCase()),
    }
    return fetchAllRows(client, 'v3Pool', where, POOL_FIELDS)
}

export function fetchV3PoolStates(
    client: PonderClient,
    { chainId, poolAddresses }: V3PoolStateFilter
): Promise<V3PoolStateRow[]> {
    if (poolAddresses?.length === 0) return Promise.resolve([])
    const where = {
        chainId,
        poolAddress_in: poolAddresses?.map((a) => a.toLowerCase()),
    }
    return fetchAllRows<V3PoolStateRow>(client, 'v3PoolState', where, POOL_STATE_FIELDS)
}

export function fetchV3PoolDayVolumes(
    client: PonderClient,
    { chainId, poolAddresses, since }: V3PoolDayVolumeFilter
): Promise<V3PoolDayVolumeRow[]> {
    if (poolAddresses?.length === 0) return Promise.resolve([])
    const where = {
        chainId,
        poolAddress_in: poolAddresses?.map((a) => a.toLowerCase()),
        dayTimestamp_gte: since,
    }
    return fetchAllRows<V3PoolDayVolumeRow>(client, 'v3PoolDayVolume', where, DAY_VOLUME_FIELDS)
}

export async function fetchV3Tokens(
    client: PonderClient,
    { chainId, prices = false }: { chainId: number; prices?: boolean }
): Promise<V3TokenRow[]> {
    if (!prices) return fetchAllRows<V3TokenRow>(client, 'v3Token', { chainId }, TOKEN_FIELDS)
    const [rawTokens, snapshots, rawNativeUsd] = await Promise.all([
        fetchAllRows<V3TokenRow>(client, 'v3Token', { chainId }, TOKEN_FIELDS),
        fetchAllRows<V3TokenPriceRow>(client, 'v3TokenSnapshot', { chainId }, TOKEN_PRICE_FIELDS),
        fetchNativeUsdPrice(client, { chainId }),
    ])
    const snapshotMap = new Map(snapshots.map((r) => [r.tokenAddr, r.lastPriceNative]))
    const wrappedNative = getWrappedNativeAddress(chainId)?.toLowerCase()
    const nativeUsd = validUsd(rawNativeUsd)

    return rawTokens.map((token) => {
        const lastPriceNative =
            token.address.toLowerCase() === wrappedNative
                ? '1'
                : (snapshotMap.get(token.address) ?? null)
        const priceNative = parseFloat(lastPriceNative ?? '')
        const priceUsd =
            nativeUsd !== null && priceNative > 0 ? validUsd(priceNative * nativeUsd) : null
        return { ...token, lastPriceNative, lastPriceUsd: priceUsd?.toString() ?? null }
    })
}

export async function fetchNativeUsdPrice(
    client: PonderClient,
    { chainId }: { chainId: number }
): Promise<number | null> {
    const data = await client.request<{ nativeUsdPrices: Items<Pick<NativeUsdPrice, 'price'>> }>(
        `query NativeUsdPrice($chainId: Int!) {
            nativeUsdPrices(where: { chainId: $chainId }, limit: 1) { items { price } }
        }`,
        { chainId }
    )
    const price = parseFloat(data.nativeUsdPrices.items[0]?.price ?? '')
    return Number.isFinite(price) ? price : null
}
