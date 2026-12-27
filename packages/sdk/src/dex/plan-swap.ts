import {
    concat,
    encodeAbiParameters,
    encodeFunctionData,
    pad,
    toHex,
    type Abi,
    type Address,
    type Hex,
} from 'viem'
import { AGG_ROUTER_JUNOSWAP_ABI } from '../abis/agg-router-junoswap.js'
import { V2_ROUTER_ABI } from '../abis/v2-router.js'
import { V3_SWAP_ROUTER_ABI } from '../abis/v3-swap-router.js'
import { WETH9_ABI } from '../abis/weth9.js'
import { getWrappedNativeAddress } from '../configs/chains.js'
import { getAggRouterDeployment } from '../configs/deployments.js'
import { findDex, type DEXType, type Protocol } from '../configs/dex.js'
import type { AggregatePlan } from './aggregate-plan.js'
import * as native from './native.js'

export interface ContractCall {
    address: Address
    abi: Abi
    functionName: string
    args: readonly unknown[]
    value?: bigint
}

export type SwapKind = 'swap' | 'wrap' | 'unwrap'

export interface SwapPlan {
    kind: SwapKind
    call: ContractCall
    taggable: boolean
    data: Hex
}

interface SwapInputBase {
    chainId: number
    tokenIn: Address
    tokenOut: Address
    amountIn: bigint
    amountOutMin: bigint
    recipient: Address
    deadline: number
    referrer?: Address | null
}

export interface DirectSwapInput extends SwapInputBase {
    protocol: Protocol
    dexId?: DEXType
    path?: Address[]
    fees?: number[]
    fee?: number
    forceUnwrapNative?: boolean
    aggregate?: undefined
}

export interface AggregateSwapInput extends SwapInputBase {
    aggregate: AggregatePlan
}

export type PlanSwapInput = DirectSwapInput | AggregateSwapInput

export class SwapPlanError extends Error {}

const ADDRESS_THIS: Address = '0x0000000000000000000000000000000000000002'
const JUNOSWAP_CALLDATA_MARKER = '0x6a756e6f' as const
const DEFAULT_REFERRER: Address = '0x0000000000000000000000000000000000000000'

export function encodeV3Path(tokens: Address[], fees: number[]): Hex {
    if (tokens.length < 2) throw new Error('Path must have at least 2 tokens')
    if (fees.length !== tokens.length - 1) throw new Error('Fees length must be tokens.length - 1')

    const parts: Hex[] = []
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]
        if (!token) throw new Error(`Token at index ${i} is undefined`)
        parts.push(token.toLowerCase() as Hex)
        if (i < fees.length) {
            const fee = fees[i]
            if (fee === undefined) throw new Error(`Fee at index ${i} is undefined`)
            parts.push(pad(toHex(fee), { size: 3 }))
        }
    }
    return concat(parts)
}

export function planSwap(input: PlanSwapInput): SwapPlan {
    const wrapOp = input.aggregate
        ? null
        : native.getWrapOperation(input.tokenIn, input.tokenOut, input.chainId)
    const kind: SwapKind = wrapOp ?? 'swap'
    const taggable = !wrapOp
    const call = wrapOp
        ? buildWrapCall(wrapOp, input.chainId, input.amountIn)
        : input.aggregate
          ? buildAggregateCall(input)
          : input.protocol === 'v2'
            ? buildV2Call(input)
            : buildV3Call(input)

    const encoded = encodeFunctionData({
        abi: call.abi,
        functionName: call.functionName,
        args: call.args,
    })
    const data = taggable
        ? concat([encoded, JUNOSWAP_CALLDATA_MARKER, input.referrer ?? DEFAULT_REFERRER])
        : encoded

    return { kind, call, taggable, data }
}

function shouldUnwrap(chainId: number, tokenOut: Address, force = false): boolean {
    return native.isNativeToken(tokenOut) && (force || !native.shouldSkipUnwrap(chainId))
}

function requireDex<P extends Protocol>(chainId: number, dexId: DEXType | undefined, protocol: P) {
    const config = findDex(chainId, dexId, protocol)
    if (!config) {
        const label = protocol.toUpperCase()
        throw new SwapPlanError(
            dexId === undefined
                ? `No ${label} dex on chain ${chainId}`
                : `No ${label} config for dex "${dexId}" on chain ${chainId}`
        )
    }
    return config
}

function buildWrapCall(op: 'wrap' | 'unwrap', chainId: number, amountIn: bigint): ContractCall {
    const address = getWrappedNativeAddress(chainId)
    if (!address) throw new SwapPlanError(`No wrapped native token configured for chain ${chainId}`)
    return op === 'wrap'
        ? { address, abi: WETH9_ABI as Abi, functionName: 'deposit', args: [], value: amountIn }
        : { address, abi: WETH9_ABI as Abi, functionName: 'withdraw', args: [amountIn] }
}

function buildV2Call(input: DirectSwapInput): ContractCall {
    const { chainId, dexId, tokenIn, tokenOut, amountIn, amountOutMin, recipient, deadline } = input
    const config = requireDex(chainId, dexId, 'v2')
    const path = native.resolveSwapPath(input.path ?? [tokenIn, tokenOut], chainId, config.wnative)
    const nativeIn = native.isNativeToken(tokenIn)
    const unwrapOut = shouldUnwrap(chainId, tokenOut, input.forceUnwrapNative)
    const tail = [amountOutMin, path, recipient, BigInt(deadline)] as const

    return {
        address: config.router,
        abi: V2_ROUTER_ABI as Abi,
        functionName: nativeIn
            ? 'swapExactETHForTokens'
            : unwrapOut
              ? 'swapExactTokensForETH'
              : 'swapExactTokensForTokens',
        args: nativeIn ? tail : [amountIn, ...tail],
        value: nativeIn ? amountIn : undefined,
    }
}

function buildV3Call(input: DirectSwapInput): ContractCall {
    const { chainId, dexId, tokenIn, tokenOut, amountIn, amountOutMin, recipient } = input
    const config = requireDex(chainId, dexId, 'v3')
    const unwrapOut = shouldUnwrap(chainId, tokenOut, input.forceUnwrapNative)
    const swapRecipient = unwrapOut ? ADDRESS_THIS : recipient
    const value = native.isNativeToken(tokenIn) ? amountIn : undefined

    let functionName: string
    let args: readonly unknown[]
    if (input.path && input.path.length > 2 && input.fees) {
        functionName = 'exactInput'
        args = [
            {
                path: encodeV3Path(native.resolveSwapPath(input.path, chainId), input.fees),
                recipient: swapRecipient,
                amountIn,
                amountOutMinimum: amountOutMin,
            },
        ]
    } else {
        if (input.fee === undefined) {
            throw new SwapPlanError('V3 single-hop swap requires a fee tier')
        }
        functionName = 'exactInputSingle'
        args = [
            {
                tokenIn: native.getSwapAddress(tokenIn, chainId),
                tokenOut: native.getSwapAddress(tokenOut, chainId),
                fee: input.fee,
                recipient: swapRecipient,
                amountIn,
                amountOutMinimum: amountOutMin,
                sqrtPriceLimitX96: 0n,
            },
        ]
    }

    const abi = V3_SWAP_ROUTER_ABI as Abi
    if (unwrapOut) {
        const swapCall = encodeFunctionData({ abi, functionName, args })
        const unwrapCall = encodeFunctionData({
            abi,
            functionName: 'unwrapWETH9',
            args: [amountOutMin, recipient],
        })
        functionName = 'multicall'
        args = [[swapCall, unwrapCall]]
    }

    return { address: config.swapRouter, abi, functionName, args, value }
}

function buildAggregateCall(input: AggregateSwapInput): ContractCall {
    const { chainId, tokenIn, tokenOut, amountIn, amountOutMin, recipient, deadline } = input
    const router = getAggRouterDeployment(chainId)?.address
    if (!router) throw new SwapPlanError(`No aggregation router deployed on chain ${chainId}`)
    if (input.aggregate.legs.length === 0) throw new SwapPlanError('Aggregate swap has no legs')

    const total = input.aggregate.legs.reduce((sum, leg) => sum + leg.amountIn, 0n)
    if (total !== amountIn) throw new SwapPlanError(`Legs sum to ${total}, expected ${amountIn}`)

    const legs = input.aggregate.legs.map((leg) => {
        if (leg.hops.length === 0) throw new SwapPlanError('Aggregate leg has no hops')
        return {
            amountIn: leg.amountIn,
            hops: leg.hops.map((h, i) => {
                if (h.tokenIn.toLowerCase() === h.tokenOut.toLowerCase()) {
                    throw new SwapPlanError(`Hop ${i} resolves to the same token`)
                }
                if (h.protocol === 'v3' && h.fee === undefined) {
                    throw new SwapPlanError(`V3 hop ${i} requires a fee tier`)
                }
                const swapData =
                    h.protocol === 'v3'
                        ? encodeAbiParameters(
                              [{ type: 'address' }, { type: 'uint24' }],
                              [h.tokenOut, h.fee!]
                          )
                        : encodeAbiParameters([{ type: 'address' }], [h.tokenOut])
                return { factory: h.factory, swapData }
            }),
        }
    })

    const params = {
        tokenIn,
        tokenOut,
        amountIn,
        minAmountOut: amountOutMin,
        recipient,
        deadline: BigInt(deadline),
        unwrapOut: shouldUnwrap(chainId, tokenOut),
        referrer: input.referrer ?? DEFAULT_REFERRER,
    }

    return {
        address: router,
        abi: AGG_ROUTER_JUNOSWAP_ABI as Abi,
        functionName: 'aggregate',
        args: [params, legs],
        value: native.isNativeToken(tokenIn) ? amountIn : undefined,
    }
}
