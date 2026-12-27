import type { Abi, Address } from 'viem'
import type { DEXType, Protocol } from '../configs/dex.js'
import { getAggRouterDeployment } from '../configs/deployments.js'
import { AGG_ROUTER_JUNOSWAP_ABI } from '../abis/agg-router-junoswap.js'
import { buildQuoteCall } from './quote-call.js'
import { batchRead, type ReadClient, type ReadResult } from './multicall.js'
import type { ContractCall } from './plan-swap.js'

const SPLIT_FRACTIONS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]

export interface SplitRouteInput {
    dexId: DEXType
    protocolType: Protocol
    quote: { amountOut: bigint }
    route: { path: Address[]; fees?: number[]; isMultiHop: boolean }
}

export interface SplitAllocation<T extends SplitRouteInput = SplitRouteInput> {
    routeA: T
    routeB: T
    amountInA: bigint
    amountInB: bigint
    predictedNetOut: bigint
}

export interface SplitQuoteParams<T extends SplitRouteInput> {
    chainId: number
    tokenIn: Address
    tokenOut: Address
    amountIn: bigint
    routes: T[]
    fractions?: number[]
}

export interface SplitQuoteResult<T extends SplitRouteInput> {
    allocation: SplitAllocation<T> | null
    aggFeeBps: number
}

export function parseQuoteAmountOut(
    protocol: Protocol,
    result: ReadResult | undefined
): bigint | null {
    if (result?.status !== 'success' || result.result == null) return null
    const amounts = result.result as readonly bigint[]
    const out = protocol === 'v3' ? amounts[0] : amounts[amounts.length - 1]
    return out != null && out > 0n ? out : null
}

function topTwoRoutes<T extends SplitRouteInput>(routes: T[]): [T, T] | null {
    const bestPerDex = new Map<DEXType, T>()
    for (const r of routes) {
        if (r.route.isMultiHop) continue
        const cur = bestPerDex.get(r.dexId)
        if (!cur || r.quote.amountOut > cur.quote.amountOut) bestPerDex.set(r.dexId, r)
    }
    const [a, b] = [...bestPerDex.values()].sort((x, y) =>
        y.quote.amountOut > x.quote.amountOut ? 1 : y.quote.amountOut < x.quote.amountOut ? -1 : 0
    )
    return a && b ? [a, b] : null
}

export async function getSplitQuote<T extends SplitRouteInput>(
    client: ReadClient,
    params: SplitQuoteParams<T>
): Promise<SplitQuoteResult<T>> {
    const { chainId, tokenIn, tokenOut, amountIn, routes, fractions = SPLIT_FRACTIONS } = params
    const router = getAggRouterDeployment(chainId)?.address
    if (!router || amountIn <= 0n) return { allocation: null, aggFeeBps: 0 }

    const feeCall: ContractCall = {
        address: router,
        abi: AGG_ROUTER_JUNOSWAP_ABI as Abi,
        functionName: 'feeBps',
        args: [],
    }
    const readFeeBps = (res: ReadResult | undefined) =>
        res?.status === 'success' ? Number(res.result) : 0
    const feeOnly = async (): Promise<SplitQuoteResult<T>> => ({
        allocation: null,
        aggFeeBps: readFeeBps((await batchRead(client, [feeCall]))[0]),
    })

    const pair = topTwoRoutes(routes)
    if (!pair) return feeOnly()

    const [routeA, routeB] = pair
    const splits = fractions.map((f): [bigint, bigint] => {
        const aIn = (amountIn * BigInt(Math.round(f * 1000))) / 1000n
        return [aIn, amountIn - aIn]
    })
    const quoteCall = (route: T, amt: bigint) =>
        buildQuoteCall({
            protocol: route.protocolType,
            chainId,
            dexId: route.dexId,
            tokenIn,
            tokenOut,
            amountIn: amt,
            fee: route.route.fees?.[0],
        })
    const calls = [
        ...splits.map(([aIn]) => quoteCall(routeA, aIn)),
        ...splits.map(([, bIn]) => quoteCall(routeB, bIn)),
    ]
    if (calls.some((c) => !c)) return feeOnly()

    const results = await batchRead(client, [...(calls as ContractCall[]), feeCall])
    const n = splits.length
    const aggFeeBps = readFeeBps(results[2 * n])
    const feeMul = BigInt(10000 - aggFeeBps)

    let allocation: SplitAllocation<T> | null = null
    for (let i = 0; i < n; i++) {
        const [amountInA, amountInB] = splits[i]!
        if (amountInA <= 0n || amountInB <= 0n) continue

        const outA = parseQuoteAmountOut(routeA.protocolType, results[i])
        const outB = parseQuoteAmountOut(routeB.protocolType, results[n + i])
        if (outA == null || outB == null) continue

        const predictedNetOut = ((outA + outB) * feeMul) / 10000n
        if (predictedNetOut <= (allocation?.predictedNetOut ?? routeA.quote.amountOut)) continue

        allocation = { routeA, routeB, amountInA, amountInB, predictedNetOut }
    }

    return { allocation, aggFeeBps }
}
