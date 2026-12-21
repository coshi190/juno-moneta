import { formatEther } from 'viem'
import type { PonderClient } from '../client.js'
import type {
    NativeUsdPrice,
    NativeUsdPriceSnapshot,
    V3Pool,
    V3PoolDayVolume,
    V3PoolState,
    V3Token,
    V3TokenSnapshot,
} from '../entities.js'
import { getWrappedNativeAddress } from '../../configs/chains.js'
import { fetchAllRows, type Items, type Row } from './internal.js'

const MAX_TOKEN_USD_PRICE = 1e12
const Q192 = 2n ** 192n
const SECONDS_PER_DAY = 86400
const DAYS_PER_YEAR = 365
const VOLUME_WINDOW_DAYS = 30
const FEE_DENOMINATOR = 1_000_000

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
const SNAPSHOT_POINT_FIELDS = ['timestamp', 'price'] as const
const TOKEN_PRICE_FIELDS = ['tokenAddr', 'lastPriceNative'] as const

type V3TokenPriceRow = Row<V3TokenSnapshot, typeof TOKEN_PRICE_FIELDS>
export type V3PoolRow = Row<V3Pool, typeof POOL_FIELDS>
export type V3TokenRow = Row<V3Token, typeof TOKEN_FIELDS> &
    Partial<Omit<V3TokenPriceRow, 'tokenAddr'> & { lastPriceUsd: string | null }>
export type V3PoolDayVolumeRow = Row<V3PoolDayVolume, typeof DAY_VOLUME_FIELDS>
export type V3PoolStateRow = Row<V3PoolState, typeof POOL_STATE_FIELDS>
export type NativeUsdPricePoint = Row<NativeUsdPriceSnapshot, typeof SNAPSHOT_POINT_FIELDS>

export interface V3PoolFilter {
    chainId: number
    protocol?: string
    addresses?: string[]
}

export interface PoolMetricsToken {
    address: string
    symbol: string
    name: string
    decimals: number
}

export interface PoolMetrics {
    address: string
    fee: number
    tickSpacing: number
    token0: PoolMetricsToken
    token1: PoolMetricsToken
    sqrtPriceX96: bigint
    tick: number | null
    liquidity: bigint
    price: number
    tvlUsd: number | null
    volume1dUsd: number | null
    volume30dUsd: number | null
    feeAprPercent: number | null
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

async function fetchV3TokensWithPrices(
    client: PonderClient,
    chainId: number
): Promise<{ tokens: V3TokenRow[]; nativeUsd: number | null }> {
    const [rawTokens, snapshots, rawNativeUsd] = await Promise.all([
        fetchAllRows<V3TokenRow>(client, 'v3Token', { chainId }, TOKEN_FIELDS),
        fetchAllRows<V3TokenPriceRow>(client, 'v3TokenSnapshot', { chainId }, TOKEN_PRICE_FIELDS),
        fetchNativeUsdPrice(client, { chainId }),
    ])
    const snapshotMap = new Map(snapshots.map((r) => [r.tokenAddr, r.lastPriceNative]))
    const wrappedNative = getWrappedNativeAddress(chainId)?.toLowerCase()
    const nativeUsd = validUsd(rawNativeUsd)

    const tokens = rawTokens.map((token) => {
        const lastPriceNative =
            token.address.toLowerCase() === wrappedNative
                ? '1'
                : (snapshotMap.get(token.address) ?? null)
        const priceNative = parseFloat(lastPriceNative ?? '')
        const priceUsd =
            nativeUsd !== null && priceNative > 0 ? validUsd(priceNative * nativeUsd) : null
        return { ...token, lastPriceNative, lastPriceUsd: priceUsd?.toString() ?? null }
    })
    return { tokens, nativeUsd }
}

export async function fetchV3Tokens(
    client: PonderClient,
    { chainId, prices = false }: { chainId: number; prices?: boolean }
): Promise<V3TokenRow[]> {
    if (!prices) return fetchAllRows<V3TokenRow>(client, 'v3Token', { chainId }, TOKEN_FIELDS)
    return (await fetchV3TokensWithPrices(client, chainId)).tokens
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

export function fetchNativeUsdPriceSnapshots(
    client: PonderClient,
    { chainId }: { chainId: number }
): Promise<NativeUsdPricePoint[]> {
    return fetchAllRows(
        client,
        'nativeUsdPriceSnapshot',
        { chainId },
        SNAPSHOT_POINT_FIELDS,
        'orderBy: "timestamp" orderDirection: "asc"'
    )
}

function priceFromSqrtPriceX96(sqrtPriceX96: bigint, dec0: number, dec1: number): number {
    if (sqrtPriceX96 <= 0n) return 0
    const raw = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 18n) / Q192
    return (Number(raw) / 1e18) * 10 ** (dec0 - dec1)
}

function poolValueUsd(
    state: V3PoolStateRow | undefined,
    t0: PoolMetricsToken,
    t1: PoolMetricsToken,
    price0: number | null,
    price1: number | null,
    nativeUsd: number | null,
    wrappedNative: string | undefined
): number | null {
    if (!state) return null
    const r0 = BigInt(state.reserve0)
    const r1 = BigInt(state.reserve1)
    const isT1Native = t1.address.toLowerCase() === wrappedNative
    if (isT1Native || t0.address.toLowerCase() === wrappedNative) {
        const sqrt = BigInt(state.sqrtPriceX96)
        if (sqrt <= 0n || nativeUsd === null) return null
        const s2 = sqrt * sqrt
        const native = isT1Native ? (r0 * s2) / Q192 + r1 : r0 + (r1 * Q192) / s2
        return Number(formatEther(native)) * nativeUsd
    }
    if (price0 === null || price1 === null) return null
    return (
        (Number(r0) / 10 ** t0.decimals) * price0 +
        (Number(r1) / 10 ** t1.decimals) * price1
    )
}

function computePoolVolumesUsd(
    rows: V3PoolDayVolumeRow[],
    nowSeconds: number
): Record<string, { volume1d: number; volume30d: number }> {
    const todayStart = Math.floor(nowSeconds / SECONDS_PER_DAY) * SECONDS_PER_DAY
    const yesterdayStart = todayStart - SECONDS_PER_DAY
    const thirtyDaysAgo = todayStart - VOLUME_WINDOW_DAYS * SECONDS_PER_DAY

    const result: Record<string, { volume1d: number; volume30d: number }> = {}
    for (const day of rows) {
        const entry = (result[day.poolAddress] ??= { volume1d: 0, volume30d: 0 })
        if (day.dayTimestamp >= yesterdayStart) entry.volume1d += day.volumeUsd
        if (day.dayTimestamp >= thirtyDaysAgo) entry.volume30d += day.volumeUsd
    }
    return result
}

function computeFeeAprPercent(
    fee: number,
    tvlUsd: number | null,
    volume30dUsd: number
): number | null {
    if (!tvlUsd || tvlUsd <= 0 || volume30dUsd <= 0) return null
    const dailyFees = (volume30dUsd / VOLUME_WINDOW_DAYS) * (fee / FEE_DENOMINATOR)
    return (dailyFees / tvlUsd) * DAYS_PER_YEAR * 100
}

const toMetricsToken = (row: V3TokenRow | undefined, address: string): PoolMetricsToken => ({
    address,
    symbol: row?.symbol ?? '',
    name: row?.name ?? '',
    decimals: row?.decimals ?? 18,
})

const toPrice = (row: V3TokenRow | undefined): number | null =>
    row?.lastPriceUsd != null ? Number(row.lastPriceUsd) : null

export async function fetchPoolMetrics(
    client: PonderClient,
    { chainId, protocol = 'junoswap' }: { chainId: number; protocol?: string }
): Promise<PoolMetrics[]> {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const [pools, { tokens, nativeUsd }] = await Promise.all([
        fetchV3Pools(client, { chainId, protocol }),
        fetchV3TokensWithPrices(client, chainId),
    ])
    if (pools.length === 0) return []

    const poolAddress_in = pools.map((p) => p.address)
    const dayTimestamp_gte = nowSeconds - (VOLUME_WINDOW_DAYS + 1) * SECONDS_PER_DAY
    const [states, dayVolumes] = await Promise.all([
        fetchAllRows<V3PoolStateRow>(
            client,
            'v3PoolState',
            { chainId, poolAddress_in },
            POOL_STATE_FIELDS
        ),
        fetchAllRows<V3PoolDayVolumeRow>(
            client,
            'v3PoolDayVolume',
            { chainId, poolAddress_in, dayTimestamp_gte },
            DAY_VOLUME_FIELDS
        ),
    ])

    const tokenMap = new Map(tokens.map((t) => [t.address.toLowerCase(), t]))
    const stateMap = new Map(states.map((s) => [s.poolAddress, s]))
    const wrappedNative = getWrappedNativeAddress(chainId)?.toLowerCase()
    const volumes = computePoolVolumesUsd(dayVolumes, nowSeconds)

    return pools.map((pool) => {
        const row0 = tokenMap.get(pool.token0.toLowerCase())
        const row1 = tokenMap.get(pool.token1.toLowerCase())
        const token0 = toMetricsToken(row0, pool.token0)
        const token1 = toMetricsToken(row1, pool.token1)
        const state = stateMap.get(pool.address)
        const sqrtPriceX96 = BigInt(state?.sqrtPriceX96 ?? 0)
        const tvlUsd = poolValueUsd(
            state,
            token0,
            token1,
            toPrice(row0),
            toPrice(row1),
            nativeUsd,
            wrappedNative
        )
        const volume = volumes[pool.address]
        return {
            address: pool.address,
            fee: pool.fee,
            tickSpacing: pool.tickSpacing,
            token0,
            token1,
            sqrtPriceX96,
            tick: state?.tick ?? null,
            liquidity: BigInt(state?.liquidity ?? 0),
            price: priceFromSqrtPriceX96(sqrtPriceX96, token0.decimals, token1.decimals),
            tvlUsd,
            volume1dUsd: volume?.volume1d ?? null,
            volume30dUsd: volume?.volume30d ?? null,
            feeAprPercent: computeFeeAprPercent(pool.fee, tvlUsd, volume?.volume30d ?? 0),
        }
    })
}
