import type { Abi, Address } from 'viem'
import { V2_ROUTER_ABI } from '../abis/v2-router.js'
import { V3_QUOTER_V2_ABI } from '../abis/v3-quoter.js'
import { findDex, type DEXType, type Protocol } from '../configs/dex.js'
import { batchRead, type ReadClient } from './multicall.js'
import * as native from './native.js'
import { encodeV3Path, type ContractCall } from './plan-swap.js'

interface QuoteCallInput {
    protocol: Protocol
    chainId: number
    dexId?: DEXType
    tokenIn: Address
    tokenOut: Address
    amountIn: bigint
    path?: Address[]
    fees?: number[]
    fee?: number
}

export interface QuoteResult {
    amountOut: bigint
    sqrtPriceX96After: bigint
    initializedTicksCrossed: number
    gasEstimate: bigint
}

export interface RouteQuoteParams {
    chainId: number
    tokenIn: Address
    tokenOut: Address
    amountIn: bigint
    dexId?: DEXType | DEXType[]
    connectors: Address[]
    maxHops?: number
    maxRouteQuotes?: number
    withPriceImpact?: boolean
}

interface ReferencedQuote<T> {
    target: T
    quote: QuoteResult | null
    priceImpact: number | undefined
    error: Error | null
}

export function buildQuoteCall(input: QuoteCallInput): ContractCall | undefined {
    const { protocol, chainId, dexId, tokenIn, tokenOut, amountIn, path, fees, fee } = input

    if (protocol === 'v2') {
        const dex = findDex(chainId, dexId, 'v2')
        if (!dex) return undefined
        const swapPath = native.resolveSwapPath(path ?? [tokenIn, tokenOut], chainId, dex.wnative)
        return {
            address: dex.router,
            abi: V2_ROUTER_ABI as Abi,
            functionName: 'getAmountsOut',
            args: [amountIn, swapPath],
        }
    }

    const dex = findDex(chainId, dexId, 'v3')
    if (!dex) return undefined
    const base = { address: dex.quoter, abi: V3_QUOTER_V2_ABI as Abi }

    if (path && path.length > 2 && fees) {
        return {
            ...base,
            functionName: 'quoteExactInput',
            args: [encodeV3Path(native.resolveSwapPath(path, chainId), fees), amountIn],
        }
    }

    const singleFee = fee ?? fees?.[0]
    if (singleFee === undefined) return undefined
    return {
        ...base,
        functionName: 'quoteExactInputSingle',
        args: [
            {
                tokenIn: native.getSwapAddress(tokenIn, chainId),
                tokenOut: native.getSwapAddress(tokenOut, chainId),
                amountIn,
                fee: singleFee,
                sqrtPriceLimitX96: 0n,
            },
        ],
    }
}

export const fromQuoterV2 = (
    [amountOut, sqrtPriceX96After, ticks, gasEstimate]: readonly [
        bigint,
        bigint,
        number | bigint,
        bigint,
    ]
): QuoteResult => ({
    amountOut,
    sqrtPriceX96After,
    initializedTicksCrossed: Number(ticks),
    gasEstimate,
})

export const fromAmountsOut = (amounts: readonly bigint[], gasEstimate = 150000n): QuoteResult => ({
    amountOut: amounts.at(-1) ?? 0n,
    sqrtPriceX96After: 0n,
    initializedTicksCrossed: 0,
    gasEstimate,
})

const priceImpactPercent = (out: bigint, amountIn: bigint, refOut: bigint, refIn: bigint) =>
    refOut > 0n && refIn > 0n && amountIn > 0n
        ? Math.max(0, (10000 - Number((out * refIn * 10000n) / (amountIn * refOut))) / 100)
        : undefined

export async function quoteWithReference<T>(
    client: ReadClient,
    amountIn: bigint,
    targets: readonly T[],
    buildCall: (target: T, amount: bigint) => ContractCall | undefined,
    decode: (raw: unknown, target: T) => QuoteResult,
    { withReference = true }: { withReference?: boolean } = {}
): Promise<ReferencedQuote<T>[]> {
    const refIn = amountIn / 1000n
    const useRef = withReference && refIn > 0n

    const calls: ContractCall[] = []
    const entries: { target: T; index: number }[] = []
    for (const target of targets) {
        const call = buildCall(target, amountIn)
        if (!call) continue
        entries.push({ target, index: calls.length })
        calls.push(call)
        if (useRef) calls.push(buildCall(target, refIn)!)
    }

    const results = await batchRead(client, calls)

    return entries.map(({ target, index }) => {
        const res = results[index]
        if (res?.status !== 'success') {
            return { target, quote: null, priceImpact: undefined, error: res?.error ?? null }
        }
        const quote = decode(res.result, target)
        const ref = useRef ? results[index + 1] : undefined
        const refOut = ref?.status === 'success' ? decode(ref.result, target).amountOut : 0n
        return {
            target,
            quote,
            priceImpact: priceImpactPercent(quote.amountOut, amountIn, refOut, refIn),
            error: null,
        }
    })
}

export function sortByAmountOut<T extends { quote: QuoteResult | null }>(outcomes: T[]): T[] {
    return outcomes.sort((a, b) => {
        const diff = (b.quote?.amountOut ?? -1n) - (a.quote?.amountOut ?? -1n)
        return diff > 0n ? 1 : diff < 0n ? -1 : 0
    })
}
