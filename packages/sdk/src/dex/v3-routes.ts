import { zeroAddress, type Abi, type Address } from 'viem'
import { V3_FACTORY_ABI } from '../abis/v3-factory.js'
import { findDex, getDexes, type DEXType } from '../configs/dex.js'
import * as native from './native.js'
import { batchRead, type ReadClient } from './multicall.js'
import {
    buildQuoteCall,
    fromQuoterV2,
    quoteWithReference,
    sortByAmountOut,
    type QuoteResult,
    type RouteQuoteParams,
} from './quote-call.js'
import type { ContractCall } from './plan-swap.js'

export const MAX_HOPS = 3
const MAX_DEEP_CONNECTORS = 3
export const MAX_ROUTE_QUOTES = 80

export interface V3QuoteOutcome {
    dexId: DEXType
    path: Address[]
    fees: number[]
    pool: Address | null
    quote: QuoteResult | null
    priceImpact: number | undefined
    error: Error | null
}

export function enumerateHopPaths(
    tokenIn: Address,
    tokenOut: Address,
    connectors: Address[],
    maxHops = MAX_HOPS
): Address[][] {
    const [inL, outL] = [tokenIn.toLowerCase(), tokenOut.toLowerCase()]
    if (inL === outL) return []

    const conns = connectors.filter((c) => {
        const l = c.toLowerCase()
        return l !== inL && l !== outL
    })

    const paths: Address[][] = [[tokenIn, tokenOut]]
    if (maxHops >= 2) paths.push(...conns.map((c) => [tokenIn, c, tokenOut]))
    if (maxHops >= 3) {
        const deep = conns.slice(0, MAX_DEEP_CONNECTORS)
        for (const c1 of deep) {
            for (const c2 of deep) {
                if (c1.toLowerCase() !== c2.toLowerCase()) paths.push([tokenIn, c1, c2, tokenOut])
            }
        }
    }
    return paths
}

function poolKey(factory: Address, tokenA: Address, tokenB: Address, fee: number): string {
    const [a, b] = [tokenA.toLowerCase(), tokenB.toLowerCase()]
    return `${factory.toLowerCase()}:${a < b ? `${a}:${b}` : `${b}:${a}`}:${fee}`
}

function crossProduct(perLeg: number[][]): number[][] {
    return perLeg.reduce<number[][]>(
        (acc, fees) => acc.flatMap((combo) => fees.map((f) => [...combo, f])),
        [[]]
    )
}

export async function getV3Quotes(
    client: ReadClient,
    params: RouteQuoteParams
): Promise<V3QuoteOutcome[]> {
    const {
        chainId,
        tokenIn,
        tokenOut,
        connectors,
        dexId,
        amountIn,
        maxHops = MAX_HOPS,
        maxRouteQuotes = MAX_ROUTE_QUOTES,
        withPriceImpact = false,
    } = params

    const dexIds =
        dexId === undefined ? getDexes(chainId, 'v3').map((d) => d.dexId) : [dexId].flat()
    const resolve = (a: Address) => native.getSwapAddress(a, chainId)
    const rawPaths = enumerateHopPaths(
        resolve(tokenIn),
        resolve(tokenOut),
        connectors.map(resolve),
        maxHops
    )
    const candidates = dexIds.flatMap((id) => {
        const cfg = findDex(chainId, id, 'v3')
        if (!cfg?.factory || !cfg?.quoter) return []
        return rawPaths.map((tokens) => ({
            dexId: id,
            factory: cfg.factory,
            feeTiers: cfg.feeTiers,
            tokens,
        }))
    })
    if (candidates.length === 0) return []

    const legCalls = new Map<string, ContractCall>()
    for (const { factory, feeTiers, tokens } of candidates) {
        for (let i = 0; i < tokens.length - 1; i++) {
            const [a, b] = [tokens[i]!, tokens[i + 1]!]
            for (const fee of feeTiers) {
                const key = poolKey(factory, a, b, fee)
                if (!legCalls.has(key)) {
                    legCalls.set(key, {
                        address: factory,
                        abi: V3_FACTORY_ABI as Abi,
                        functionName: 'getPool',
                        args: [a, b, fee],
                    })
                }
            }
        }
    }

    const keys = [...legCalls.keys()]
    const results = await batchRead(client, [...legCalls.values()])
    const existing = new Map<string, Address>()
    results.forEach((res, i) => {
        const pool = res.status === 'success' ? (res.result as Address | undefined) : undefined
        if (pool && pool.toLowerCase() !== zeroAddress) existing.set(keys[i]!, pool)
    })

    const routes = candidates
        .flatMap(({ dexId, factory, feeTiers, tokens }) => {
            const perLegFees = tokens
                .slice(0, -1)
                .map((a, i) =>
                    feeTiers.filter((fee) => existing.has(poolKey(factory, a, tokens[i + 1]!, fee)))
                )
            if (perLegFees.some((f) => f.length === 0)) return []
            return crossProduct(perLegFees).map((fees) => ({ dexId, factory, tokens, fees }))
        })
        .slice(0, maxRouteQuotes)
    if (routes.length === 0) return []

    const quotes = await quoteWithReference(
        client,
        amountIn,
        routes,
        ({ dexId, tokens, fees }, amount) =>
            buildQuoteCall({
                protocol: 'v3',
                chainId,
                dexId,
                tokenIn: tokens[0]!,
                tokenOut: tokens.at(-1)!,
                amountIn: amount,
                path: tokens,
                fees,
            }),
        (raw, { tokens }) => {
            if (tokens.length === 2) {
                return fromQuoterV2(raw as [bigint, bigint, number | bigint, bigint])
            }
            const [amountOut, , , gasEstimate] = raw as [bigint, bigint[], number[], bigint]
            return {
                amountOut,
                sqrtPriceX96After: 0n,
                initializedTicksCrossed: 0,
                gasEstimate: gasEstimate ?? 0n,
            }
        },
        { withReference: withPriceImpact }
    )

    return sortByAmountOut(
        quotes.map(({ target: { dexId, factory, tokens, fees }, quote, priceImpact, error }) => {
            const filled = quote && quote.amountOut > 0n ? quote : null
            const pool =
                tokens.length === 2
                    ? (existing.get(poolKey(factory, tokens[0]!, tokens[1]!, fees[0]!)) ?? null)
                    : null
            return {
                dexId,
                path: tokens,
                fees,
                pool,
                quote: filled,
                priceImpact: filled ? priceImpact : undefined,
                error: filled ? null : (error ?? new Error(`Quote failed for ${dexId}`)),
            }
        })
    )
}
