import type { Address } from 'viem'
import { getDexes, type Protocol, type DEXType } from '../configs/dex.js'
import * as native from './native.js'
import { buildQuoteCall } from './quote-call.js'
import { parseQuoteAmountOut } from './split-routing.js'
import { batchRead, type ReadClient } from './multicall.js'
import type { ContractCall } from './plan-swap.js'

const MAX_CROSS_CONNECTORS = 3

export interface CrossDexHop {
    dexId: DEXType
    protocol: Protocol
    factory: Address
    tokenIn: Address
    tokenOut: Address
    fee?: number
}

export interface CrossDexLeg {
    hops: CrossDexHop[]
    predictedOut: bigint
}

export interface CrossDexQuoteParams {
    chainId: number
    tokenIn: Address
    tokenOut: Address
    amountIn: bigint
    connectors: readonly Address[]
    maxConnectors?: number
}

function candidateHops(tokenIn: Address, tokenOut: Address, chainId: number): CrossDexHop[] {
    if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) return []
    const v2: CrossDexHop[] = getDexes(chainId, 'v2')
        .filter((d) => d.factory && d.router)
        .map((d) => ({ dexId: d.dexId, protocol: 'v2', factory: d.factory, tokenIn, tokenOut }))
    const v3: CrossDexHop[] = getDexes(chainId, 'v3')
        .filter((d) => d.factory && d.quoter)
        .flatMap((d) =>
            d.feeTiers.map((fee) => ({
                dexId: d.dexId,
                protocol: 'v3',
                factory: d.factory,
                tokenIn,
                tokenOut,
                fee,
            }))
        )
    return [...v2, ...v3]
}

function selectConnectors(
    tokenIn: Address,
    tokenOut: Address,
    connectors: readonly Address[],
    max = MAX_CROSS_CONNECTORS
): Address[] {
    const seen = new Set([tokenIn.toLowerCase(), tokenOut.toLowerCase()])
    const out: Address[] = []
    for (const c of connectors) {
        if (out.length >= max) break
        const key = c.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        out.push(c)
    }
    return out
}

async function quoteBestHops<T>(
    client: ReadClient,
    chainId: number,
    groups: readonly { context: T; tokenIn: Address; tokenOut: Address; amountIn: bigint }[]
): Promise<{ context: T; hop: CrossDexHop; output: bigint }[]> {
    const calls: ContractCall[] = []
    const batches: { context: T; hops: CrossDexHop[]; start: number }[] = []

    for (const { context, tokenIn, tokenOut, amountIn } of groups) {
        const hops: CrossDexHop[] = []
        const start = calls.length
        for (const hop of candidateHops(tokenIn, tokenOut, chainId)) {
            const call = buildQuoteCall({ ...hop, chainId, amountIn })
            if (!call) continue
            hops.push(hop)
            calls.push(call)
        }
        if (hops.length) batches.push({ context, hops, start })
    }
    if (!calls.length) return []

    const results = await batchRead(client, calls)
    const winners: { context: T; hop: CrossDexHop; output: bigint }[] = []

    for (const { context, hops, start } of batches) {
        let best: { hop: CrossDexHop; output: bigint } | null = null
        for (let i = 0; i < hops.length; i++) {
            const hop = hops[i]!
            const output = parseQuoteAmountOut(hop.protocol, results[start + i])
            if (output && output > 0n && (!best || output > best.output)) best = { hop, output }
        }
        if (best) winners.push({ context, ...best })
    }
    return winners
}

export async function getCrossDexQuote(
    client: ReadClient,
    params: CrossDexQuoteParams
): Promise<CrossDexLeg | null> {
    const { chainId, amountIn, connectors, maxConnectors } = params
    if (amountIn <= 0n) return null

    const tokenIn = native.getSwapAddress(params.tokenIn, chainId)
    const tokenOut = native.getSwapAddress(params.tokenOut, chainId)
    if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) return null

    const selected = selectConnectors(tokenIn, tokenOut, connectors, maxConnectors)
    if (!selected.length) return null

    const hop1s = await quoteBestHops(
        client,
        chainId,
        selected.map((connector) => ({
            context: connector,
            tokenIn,
            tokenOut: connector,
            amountIn,
        }))
    )
    if (!hop1s.length) return null

    const hop2s = await quoteBestHops(
        client,
        chainId,
        hop1s.map((hop1) => ({
            context: hop1.hop,
            tokenIn: hop1.context,
            tokenOut,
            amountIn: hop1.output,
        }))
    )

    let best: CrossDexLeg | null = null
    for (const { context: hop1, hop: hop2, output } of hop2s) {
        if (!best || output > best.predictedOut) {
            best = { hops: [hop1, hop2], predictedOut: output }
        }
    }
    return best
}
