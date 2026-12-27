import type { Abi, Address } from 'viem'
import { BONDING_CURVE_JUNOSWAP_V1_ABI as V1_ABI } from '../abis/bc-juno-v1.js'
import { BONDING_CURVE_JUNOSWAP_V1_1_ABI as V1_1_ABI } from '../abis/bc-juno-v1-1.js'
import { DEFAULT_LAUNCHPAD_ID, getBondingCurveDeployment } from '../configs/deployments.js'
import { SwapPlanError, type ContractCall } from './plan-swap.js'

export interface CurveTokenMetadata {
    name: string
    symbol: string
    logo: string
    description: string
    link1: string
    link2: string
    link3: string
}

export type CurveAction =
    | { kind: 'create'; metadata: CurveTokenMetadata; value: bigint }
    | { kind: 'buy'; token: Address; minOut: bigint; value: bigint }
    | { kind: 'sell'; token: Address; amountIn: bigint; minOut: bigint }
    | { kind: 'graduate'; token: Address }

const toCall = (a: CurveAction): Omit<ContractCall, 'address' | 'abi'> => {
    switch (a.kind) {
        case 'create': {
            const { name, symbol, logo, description, link1, link2, link3 } = a.metadata
            return {
                functionName: 'createToken',
                args: [name, symbol, logo, description, link1, link2, link3],
                value: a.value,
            }
        }
        case 'buy':
            return { functionName: 'buy', args: [a.token, a.minOut], value: a.value }
        case 'sell':
            return { functionName: 'sell', args: [a.token, a.amountIn, a.minOut] }
        case 'graduate':
            return { functionName: 'graduate', args: [a.token] }
    }
}

export function planCurveCall(
    chainId: number,
    action: CurveAction,
    launchpadId: string = DEFAULT_LAUNCHPAD_ID
): ContractCall {
    const deployment = getBondingCurveDeployment(chainId, launchpadId)
    if (!deployment) {
        throw new SwapPlanError(`No "${launchpadId}" bonding curve deployed on chain ${chainId}`)
    }
    const abi = (launchpadId === 'junoswap-v1_1' ? V1_1_ABI : V1_ABI) as Abi
    return { address: deployment.address, abi, ...toCall(action) }
}
