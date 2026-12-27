import type { Address } from 'viem'
import { findDex } from '../configs/dex.js'
import * as native from './native.js'
import { SwapPlanError } from './plan-swap.js'
import { getCrossDexQuote, type CrossDexHop } from './cross-dex-routing.js'
import { getSplitQuote, type SplitRouteInput } from './split-routing.js'
import type { ReadClient } from './multicall.js'

export interface AggregateLeg {
    amountIn: bigint
    hops: CrossDexHop[]
}

export interface AggregatePlan {
    kind: 'split' | 'cross-dex'
    legs: AggregateLeg[]
    predictedNetOut: bigint
}

export interface PlanDisplayLeg {
    percent: number
    hops: CrossDexHop[]
}

export interface AggregatePlanParams<T extends SplitRouteInput> {
    chainId: number
    tokenIn: Address
    tokenOut: Address
    amountIn: bigint
    routes: T[]
    connectors: readonly Address[]
    maxConnectors?: number
    marginBps?: number
}

export interface PickedAggregatePlan {
    plan: AggregatePlan
    legs: PlanDisplayLeg[]
    bestSingleOut: bigint
    beatsSingle: boolean
}

function routeHops(route: SplitRouteInput, chainId: number): CrossDexHop[] {
    const config = findDex(chainId, route.dexId, route.protocolType)
    if (!config?.factory) {
        throw new SwapPlanError(
            `No ${route.protocolType} factory for ${route.dexId} on chain ${chainId}`
        )
    }

    const wnative = config.protocol === 'v2' ? config.wnative : undefined
    const path = native.resolveSwapPath(route.route.path, chainId, wnative)

    return path.slice(0, -1).map((tokenIn, i) => ({
        dexId: route.dexId,
        protocol: route.protocolType,
        factory: config.factory,
        tokenIn,
        tokenOut: path[i + 1]!,
        fee: config.protocol === 'v3' ? route.route.fees?.[i] : undefined,
    }))
}

export async function getAggregatePlan<T extends SplitRouteInput>(
    client: ReadClient,
    params: AggregatePlanParams<T>
): Promise<PickedAggregatePlan | null> {
    const { chainId, amountIn, routes, marginBps = 0 } = params

    const [{ allocation, aggFeeBps }, crossDex] = await Promise.all([
        getSplitQuote(client, params),
        getCrossDexQuote(client, params),
    ])

    const splitPlan: AggregatePlan | null = allocation && {
        kind: 'split',
        predictedNetOut: allocation.predictedNetOut,
        legs: [
            { amountIn: allocation.amountInA, hops: routeHops(allocation.routeA, chainId) },
            { amountIn: allocation.amountInB, hops: routeHops(allocation.routeB, chainId) },
        ],
    }
    const crossPlan: AggregatePlan | null = crossDex && {
        kind: 'cross-dex',
        predictedNetOut: (crossDex.predictedOut * BigInt(10000 - aggFeeBps)) / 10000n,
        legs: [{ amountIn, hops: crossDex.hops }],
    }

    const plan =
        splitPlan && (!crossPlan || splitPlan.predictedNetOut >= crossPlan.predictedNetOut)
            ? splitPlan
            : crossPlan
    if (!plan) return null

    const totalIn = plan.legs.reduce((sum, l) => sum + l.amountIn, 0n)
    const bestSingleOut = routes.reduce(
        (best, r) => (r.quote.amountOut > best ? r.quote.amountOut : best),
        0n
    )

    return {
        plan,
        legs: plan.legs.map((l) => ({
            percent: totalIn === 0n ? 0 : Number((l.amountIn * 10000n) / totalIn) / 100,
            hops: l.hops,
        })),
        bestSingleOut,
        beatsSingle: plan.predictedNetOut * 10000n > bestSingleOut * BigInt(10000 + marginBps),
    }
}
