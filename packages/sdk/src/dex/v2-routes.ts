import { zeroAddress, type Abi, type Address } from 'viem'
import { V2_FACTORY_ABI } from '../abis/v2-factory.js'
import { findDex, getDexes, type DEXType } from '../configs/dex.js'
import * as native from './native.js'
import { batchRead, type ReadClient } from './multicall.js'
import {
    buildQuoteCall,
    fromAmountsOut,
    quoteWithReference,
    sortByAmountOut,
    type QuoteResult,
    type RouteQuoteParams,
} from './quote-call.js'
import { enumerateHopPaths, MAX_HOPS, MAX_ROUTE_QUOTES } from './v3-routes.js'
import type { ContractCall } from './plan-swap.js'

export interface V2QuoteOutcome {
    dexId: DEXType
    path: Address[]
    pair: Address | null
    quote: QuoteResult | null
    priceImpact: number | undefined
    error: Error | null
}

function pairKey(factory: Address, tokenA: Address, tokenB: Address): string {
    const [a, b] = [tokenA.toLowerCase(), tokenB.toLowerCase()]
    return `${factory.toLowerCase()}:${a < b ? `${a}:${b}` : `${b}:${a}`}`
}

export async function getV2Quotes(
    client: ReadClient,
    params: RouteQuoteParams
): Promise<V2QuoteOutcome[]> {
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
        dexId === undefined ? getDexes(chainId, 'v2').map((d) => d.dexId) : [dexId].flat()
    const candidates = dexIds.flatMap((id) => {
        const cfg = findDex(chainId, id, 'v2')
        if (!cfg?.factory) return []
        const factory = cfg.factory
        const resolve = (a: Address) => native.getSwapAddress(a, chainId, cfg.wnative)
        return enumerateHopPaths(
            resolve(tokenIn),
            resolve(tokenOut),
            connectors.map(resolve),
            maxHops
        ).map((tokens) => ({ dexId: id, factory, tokens }))
    })
    if (candidates.length === 0) return []

    const legCalls = new Map<string, ContractCall>()
    for (const { factory, tokens } of candidates) {
        for (let i = 0; i < tokens.length - 1; i++) {
            const [a, b] = [tokens[i]!, tokens[i + 1]!]
            const key = pairKey(factory, a, b)
            if (!legCalls.has(key)) {
                legCalls.set(key, {
                    address: factory,
                    abi: V2_FACTORY_ABI as Abi,
                    functionName: 'getPair',
                    args: [a, b],
                })
            }
        }
    }

    const keys = [...legCalls.keys()]
    const results = await batchRead(client, [...legCalls.values()])
    const existing = new Map<string, Address>()
    results.forEach((res, i) => {
        const pair = res.status === 'success' ? (res.result as Address | undefined) : undefined
        if (pair && pair.toLowerCase() !== zeroAddress) existing.set(keys[i]!, pair)
    })

    const viable = candidates
        .filter(({ factory, tokens }) =>
            tokens.slice(0, -1).every((a, i) => existing.has(pairKey(factory, a, tokens[i + 1]!)))
        )
        .slice(0, maxRouteQuotes)
    if (viable.length === 0) return []

    const quotes = await quoteWithReference(
        client,
        amountIn,
        viable,
        ({ dexId, tokens }, amount) =>
            buildQuoteCall({
                protocol: 'v2',
                chainId,
                dexId,
                tokenIn: tokens[0]!,
                tokenOut: tokens.at(-1)!,
                amountIn: amount,
                path: tokens,
            }),
        (raw, { tokens }) =>
            fromAmountsOut(raw as readonly bigint[], tokens.length > 2 ? 200000n : 150000n),
        { withReference: withPriceImpact }
    )

    return sortByAmountOut(
        quotes.map(({ target: { dexId, factory, tokens }, quote, priceImpact, error }) => {
            const filled = quote && quote.amountOut > 0n ? quote : null
            const pair =
                tokens.length === 2
                    ? (existing.get(pairKey(factory, tokens[0]!, tokens[1]!)) ?? null)
                    : null
            return {
                dexId,
                path: tokens,
                pair,
                quote: filled,
                priceImpact: filled ? priceImpact : undefined,
                error: filled ? null : (error ?? new Error(`Quote failed for ${dexId}`)),
            }
        })
    )
}
