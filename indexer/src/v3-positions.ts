import { ponder } from 'ponder:registry'
import schema from 'ponder:schema'
import { NONFUNGIBLE_POSITION_MANAGER_ABI } from './abis/nonfungible-position-manager.js'
import { getDexes } from './registry.js'

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

function addLiquidity(current: string, delta: bigint): string {
    return (BigInt(current) + delta).toString()
}

function subLiquidity(current: string, delta: bigint): string {
    const next = BigInt(current) - delta
    return (next < 0n ? 0n : next).toString()
}

async function readPosition(
    client: any,
    chainId: number,
    tokenId: bigint
): Promise<{
    token0: string
    token1: string
    fee: number
    tickLower: number
    tickUpper: number
} | null> {
    const manager = getDexes(chainId, 'v3').find((dex) => dex.dexId === 'junoswap')?.positionManager
    if (!manager) return null
    try {
        const pos = (await client.readContract({
            abi: NONFUNGIBLE_POSITION_MANAGER_ABI,
            functionName: 'positions',
            address: manager,
            args: [tokenId],
            cache: 'immutable',
        })) as readonly [bigint, string, string, string, number, number, number, ...unknown[]]
        return {
            token0: pos[2],
            token1: pos[3],
            fee: Number(pos[4]),
            tickLower: Number(pos[5]),
            tickUpper: Number(pos[6]),
        }
    } catch {
        return null
    }
}

async function ensurePosition(
    context: any,
    chainId: number,
    tokenId: bigint,
    owner: string,
    event: any
): Promise<boolean> {
    const id = `${chainId}-${tokenId}`
    const existing = await context.db.find(schema.v3Position, { id })
    if (existing) return true

    const pos = await readPosition(context.client, chainId, tokenId)
    if (!pos) return false

    await context.db
        .insert(schema.v3Position)
        .values({
            id,
            chainId,
            tokenId: tokenId.toString(),
            owner,
            token0: pos.token0.toLowerCase(),
            token1: pos.token1.toLowerCase(),
            fee: pos.fee,
            tickLower: pos.tickLower,
            tickUpper: pos.tickUpper,
            liquidity: '0',
            tokensOwed0: '0',
            tokensOwed1: '0',
            createdAtBlock: Number(event.block.number),
            updatedAt: Number(event.block.timestamp),
        })
        .onConflictDoNothing()
    return true
}

async function handleTransfer(context: any, chainId: number, event: any) {
    const { from, to, tokenId } = event.args
    const id = `${chainId}-${tokenId}`
    const owner = String(to).toLowerCase()
    const timestamp = Number(event.block.timestamp)

    if (String(from).toLowerCase() === ZERO_ADDRESS) {
        await ensurePosition(context, chainId, tokenId, owner, event)
        return
    }

    const existing = await context.db.find(schema.v3Position, { id })
    if (existing) {
        await context.db.update(schema.v3Position, { id }).set({ owner, updatedAt: timestamp })
    } else {
        await ensurePosition(context, chainId, tokenId, owner, event)
    }
}

async function handleIncrease(context: any, chainId: number, event: any) {
    const { tokenId, liquidity } = event.args
    const id = `${chainId}-${tokenId}`
    const timestamp = Number(event.block.timestamp)

    if (!(await ensurePosition(context, chainId, tokenId, ZERO_ADDRESS, event))) return

    const row = await context.db.find(schema.v3Position, { id })
    if (!row) return
    await context.db.update(schema.v3Position, { id }).set({
        liquidity: addLiquidity(row.liquidity, liquidity),
        updatedAt: timestamp,
    })
}

async function handleDecrease(context: any, chainId: number, event: any) {
    const { tokenId, liquidity } = event.args
    const id = `${chainId}-${tokenId}`
    const row = await context.db.find(schema.v3Position, { id })
    if (!row) return
    await context.db.update(schema.v3Position, { id }).set({
        liquidity: subLiquidity(row.liquidity, liquidity),
        updatedAt: Number(event.block.timestamp),
    })
}

async function handleCollect(context: any, chainId: number, event: any) {
    const { tokenId } = event.args
    const id = `${chainId}-${tokenId}`
    const row = await context.db.find(schema.v3Position, { id })
    if (!row) return
    await context.db.update(schema.v3Position, { id }).set({
        tokensOwed0: '0',
        tokensOwed1: '0',
        updatedAt: Number(event.block.timestamp),
    })
}

ponder.on('NftPositionManager:Transfer', ({ event, context }) =>
    handleTransfer(context, 25925, event)
)
ponder.on('NftPositionManager:IncreaseLiquidity', ({ event, context }) =>
    handleIncrease(context, 25925, event)
)
ponder.on('NftPositionManager:DecreaseLiquidity', ({ event, context }) =>
    handleDecrease(context, 25925, event)
)
ponder.on('NftPositionManager:Collect', ({ event, context }) =>
    handleCollect(context, 25925, event)
)

ponder.on('NftPositionManagerBitkub:Transfer', ({ event, context }) =>
    handleTransfer(context, 96, event)
)
ponder.on('NftPositionManagerBitkub:IncreaseLiquidity', ({ event, context }) =>
    handleIncrease(context, 96, event)
)
ponder.on('NftPositionManagerBitkub:DecreaseLiquidity', ({ event, context }) =>
    handleDecrease(context, 96, event)
)
ponder.on('NftPositionManagerBitkub:Collect', ({ event, context }) =>
    handleCollect(context, 96, event)
)

ponder.on('NftPositionManagerJbc:Transfer', ({ event, context }) =>
    handleTransfer(context, 8899, event)
)
ponder.on('NftPositionManagerJbc:IncreaseLiquidity', ({ event, context }) =>
    handleIncrease(context, 8899, event)
)
ponder.on('NftPositionManagerJbc:DecreaseLiquidity', ({ event, context }) =>
    handleDecrease(context, 8899, event)
)
ponder.on('NftPositionManagerJbc:Collect', ({ event, context }) =>
    handleCollect(context, 8899, event)
)
