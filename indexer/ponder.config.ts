import { createConfig, factory } from 'ponder'
import { getChains, getDexes, getLaunchpads, getSeedPoolAddresses } from './src/registry.js'
import { AGG_ROUTER_JUNOSWAP_ABI } from './src/abis/agg-router-junoswap.js'
import { ERC20_ABI } from './src/abis/erc20.js'
import { NONFUNGIBLE_POSITION_MANAGER_ABI } from './src/abis/nonfungible-position-manager.js'
import { V2_FACTORY_ABI } from './src/abis/v2-factory.js'
import { V3_FACTORY_ABI } from './src/abis/v3-factory.js'
import { V3_POOL_ABI } from './src/abis/v3-pool.js'
import { V3_STAKER_ABI } from './src/abis/v3-staker.js'
import { V2_PAIR_ABI } from './src/abis/v2-pair.js'
import { FEE_COLLECTOR_ABI } from './src/abis/fee-collector.js'
import aggRouter from './config/agg-router.json'

const CHAINS = getChains()

const DEFAULT_RPC_URLS: Record<number, string> = {
    [CHAINS.kubTestnet]: 'https://rpc-testnet.bitkubchain.io',
    [CHAINS.bitkub]: 'https://rpc.bitkubchain.io',
    [CHAINS.jbc]: 'https://rpc-l1.jibchain.net',
}

function v2Factory(chainId: number, dexId: string): `0x${string}` {
    const factoryAddress = getDexes(chainId, 'v2').find((dex) => dex.dexId === dexId)?.factory
    if (!factoryAddress) throw new Error(`No enabled V2 config for ${dexId} on chain ${chainId}`)
    return factoryAddress
}

function v3Factory(chainId: number, dexId: string): `0x${string}` {
    const factoryAddress = getDexes(chainId, 'v3').find((dex) => dex.dexId === dexId)?.factory
    if (!factoryAddress) throw new Error(`No enabled V3 config for ${dexId} on chain ${chainId}`)
    return factoryAddress
}

function v3PositionManager(chainId: number, dexId: string): `0x${string}` {
    const address = getDexes(chainId, 'v3').find((dex) => dex.dexId === dexId)?.positionManager
    if (!address) throw new Error(`No positionManager for ${dexId} on chain ${chainId}`)
    return address
}

function v3Staker(chainId: number, dexId: string): `0x${string}` {
    const address = getDexes(chainId, 'v3').find((dex) => dex.dexId === dexId)?.staker
    if (!address) throw new Error(`No V3 staker for ${dexId} on chain ${chainId}`)
    return address
}

const abiEvent = <TAbi extends readonly { type: string; name?: string }[], TName extends string>(
    abi: TAbi,
    name: TName
): Extract<TAbi[number], { type: 'event'; name: TName }> => {
    const event = abi.find(
        (e): e is Extract<TAbi[number], { type: 'event'; name: TName }> =>
            e.type === 'event' && e.name === name
    )
    if (!event) throw new Error(`Event ${name} not found in ABI`)
    return event
}

const PAIR_CREATED_EVENT = abiEvent(V2_FACTORY_ABI, 'PairCreated')
const V3_POOL_CREATED_EVENT = abiEvent(V3_FACTORY_ABI, 'PoolCreated')
const AGG_ROUTER_BITKUB = {
    address: aggRouter.bitkub.address as `0x${string}`,
    startBlock: aggRouter.bitkub.startBlock,
}

const launchpadContracts: Record<string, object> = {}
for (const launchpad of getLaunchpads()) {
    const { abi, address, startBlock, creationEvent, contracts } = launchpad
    const chain = launchpad.chainSlug
    const created = abiEvent(abi, creationEvent.name)

    launchpadContracts[contracts.curve] = { abi, chain, address, startBlock }
    launchpadContracts[contracts.token] = {
        abi: ERC20_ABI,
        chain,
        address: factory({ address, event: created, parameter: creationEvent.tokenParam }),
        startBlock,
    }
    if (contracts.market) {
        launchpadContracts[contracts.market] = {
            abi: launchpad.marketAbi,
            chain,
            address: factory({ address, event: created, parameter: creationEvent.marketParam! }),
            startBlock,
        }
    }
    if (contracts.feeCollector) {
        launchpadContracts[contracts.feeCollector] = {
            abi: FEE_COLLECTOR_ABI,
            chain,
            address: launchpad.feeCollector,
            startBlock,
        }
    }
}

const V3_TESTNET_START = 23900000
const V3_BITKUB_START = 25000000
const V3_JBC_START = 2900000
const V3_STAKER_TESTNET_START = 25824963
const V3_STAKER_BITKUB_START = 28844994
const V3_STAKER_JBC_START = 4990196
const BITKUB_SWAP_START = AGG_ROUTER_BITKUB.startBlock
const JBC_SWAP_START = 8073843

const connectionString = process.env.DATABASE_URL
if (!connectionString) {
    throw new Error('DATABASE_URL is required — the indexer uses Postgres (PGlite is disabled)')
}

export default createConfig({
    database: { kind: 'postgres', connectionString },
    chains: {
        kubTestnet: {
            id: CHAINS.kubTestnet,
            rpc: process.env.PONDER_RPC_URL_25925 ?? DEFAULT_RPC_URLS[CHAINS.kubTestnet]!,
        },
        bitkub: {
            id: CHAINS.bitkub,
            rpc: process.env.PONDER_RPC_URL_96 ?? DEFAULT_RPC_URLS[CHAINS.bitkub]!,
            ethGetLogsBlockRange: 50_000,
        },
        jbc: {
            id: CHAINS.jbc,
            rpc: process.env.PONDER_RPC_URL_8899 ?? DEFAULT_RPC_URLS[CHAINS.jbc]!,
        },
    },
    contracts: {
        ...launchpadContracts,
        V3Factory: {
            abi: V3_FACTORY_ABI,
            chain: 'kubTestnet',
            address: v3Factory(CHAINS.kubTestnet, 'junoswap'),
            startBlock: V3_TESTNET_START,
        },
        V3Pool: {
            abi: V3_POOL_ABI,
            chain: 'kubTestnet',
            address: factory({
                address: v3Factory(CHAINS.kubTestnet, 'junoswap'),
                event: V3_POOL_CREATED_EVENT,
                parameter: 'pool',
            }),
            startBlock: V3_TESTNET_START,
        },
        V3FactoryBitkub: {
            abi: V3_FACTORY_ABI,
            chain: 'bitkub',
            address: v3Factory(CHAINS.bitkub, 'junoswap'),
            startBlock: V3_BITKUB_START,
        },
        V3PoolBitkub: {
            abi: V3_POOL_ABI,
            chain: 'bitkub',
            address: factory({
                address: v3Factory(CHAINS.bitkub, 'junoswap'),
                event: V3_POOL_CREATED_EVENT,
                parameter: 'pool',
            }),
            startBlock: V3_BITKUB_START,
        },
        V3FactoryJbc: {
            abi: V3_FACTORY_ABI,
            chain: 'jbc',
            address: v3Factory(CHAINS.jbc, 'junoswap'),
            startBlock: V3_JBC_START,
        },
        V3PoolJbc: {
            abi: V3_POOL_ABI,
            chain: 'jbc',
            address: factory({
                address: v3Factory(CHAINS.jbc, 'junoswap'),
                event: V3_POOL_CREATED_EVENT,
                parameter: 'pool',
            }),
            startBlock: V3_JBC_START,
        },
        NftPositionManager: {
            abi: NONFUNGIBLE_POSITION_MANAGER_ABI,
            chain: 'kubTestnet',
            address: v3PositionManager(CHAINS.kubTestnet, 'junoswap'),
            startBlock: V3_TESTNET_START,
        },
        NftPositionManagerBitkub: {
            abi: NONFUNGIBLE_POSITION_MANAGER_ABI,
            chain: 'bitkub',
            address: v3PositionManager(CHAINS.bitkub, 'junoswap'),
            startBlock: V3_BITKUB_START,
        },
        NftPositionManagerJbc: {
            abi: NONFUNGIBLE_POSITION_MANAGER_ABI,
            chain: 'jbc',
            address: v3PositionManager(CHAINS.jbc, 'junoswap'),
            startBlock: V3_JBC_START,
        },
        V3Staker: {
            abi: V3_STAKER_ABI,
            chain: 'kubTestnet',
            address: v3Staker(CHAINS.kubTestnet, 'junoswap'),
            startBlock: V3_STAKER_TESTNET_START,
        },
        V3StakerBitkub: {
            abi: V3_STAKER_ABI,
            chain: 'bitkub',
            address: v3Staker(CHAINS.bitkub, 'junoswap'),
            startBlock: V3_STAKER_BITKUB_START,
        },
        V3StakerJbc: {
            abi: V3_STAKER_ABI,
            chain: 'jbc',
            address: v3Staker(CHAINS.jbc, 'junoswap'),
            startBlock: V3_STAKER_JBC_START,
        },
        JibswapFactory: {
            abi: V2_FACTORY_ABI,
            chain: 'jbc',
            address: v2Factory(CHAINS.jbc, 'jibswap'),
            startBlock: JBC_SWAP_START,
        },
        JibswapPairSeeded: {
            abi: V2_PAIR_ABI,
            chain: 'jbc',
            address: getSeedPoolAddresses('jibswap'),
            startBlock: JBC_SWAP_START,
        },
        JibswapPair: {
            abi: V2_PAIR_ABI,
            chain: 'jbc',
            address: factory({
                address: v2Factory(CHAINS.jbc, 'jibswap'),
                event: PAIR_CREATED_EVENT,
                parameter: 'pair',
            }),
            startBlock: JBC_SWAP_START,
        },
        UdonswapFactory: {
            abi: V2_FACTORY_ABI,
            chain: 'bitkub',
            address: v2Factory(CHAINS.bitkub, 'udonswap'),
            startBlock: BITKUB_SWAP_START,
        },
        UdonswapPairSeeded: {
            abi: V2_PAIR_ABI,
            chain: 'bitkub',
            address: getSeedPoolAddresses('udonswap'),
            startBlock: BITKUB_SWAP_START,
        },
        UdonswapPair: {
            abi: V2_PAIR_ABI,
            chain: 'bitkub',
            address: factory({
                address: v2Factory(CHAINS.bitkub, 'udonswap'),
                event: PAIR_CREATED_EVENT,
                parameter: 'pair',
            }),
            startBlock: BITKUB_SWAP_START,
        },
        PonderFactory: {
            abi: V2_FACTORY_ABI,
            chain: 'bitkub',
            address: v2Factory(CHAINS.bitkub, 'ponder'),
            startBlock: BITKUB_SWAP_START,
        },
        PonderPairSeeded: {
            abi: V2_PAIR_ABI,
            chain: 'bitkub',
            address: getSeedPoolAddresses('ponder'),
            startBlock: BITKUB_SWAP_START,
        },
        PonderPair: {
            abi: V2_PAIR_ABI,
            chain: 'bitkub',
            address: factory({
                address: v2Factory(CHAINS.bitkub, 'ponder'),
                event: PAIR_CREATED_EVENT,
                parameter: 'pair',
            }),
            startBlock: BITKUB_SWAP_START,
        },
        DiamonFactory: {
            abi: V2_FACTORY_ABI,
            chain: 'bitkub',
            address: v2Factory(CHAINS.bitkub, 'diamon'),
            startBlock: BITKUB_SWAP_START,
        },
        DiamonPairSeeded: {
            abi: V2_PAIR_ABI,
            chain: 'bitkub',
            address: getSeedPoolAddresses('diamon'),
            startBlock: BITKUB_SWAP_START,
        },
        DiamonPair: {
            abi: V2_PAIR_ABI,
            chain: 'bitkub',
            address: factory({
                address: v2Factory(CHAINS.bitkub, 'diamon'),
                event: PAIR_CREATED_EVENT,
                parameter: 'pair',
            }),
            startBlock: BITKUB_SWAP_START,
        },
        KublerxV3Factory: {
            abi: V3_FACTORY_ABI,
            chain: 'bitkub',
            address: v3Factory(CHAINS.bitkub, 'kublerx'),
            startBlock: BITKUB_SWAP_START,
        },
        KublerxV3PoolSeeded: {
            abi: V3_POOL_ABI,
            chain: 'bitkub',
            address: getSeedPoolAddresses('kublerx'),
            startBlock: BITKUB_SWAP_START,
        },
        KublerxV3Pool: {
            abi: V3_POOL_ABI,
            chain: 'bitkub',
            address: factory({
                address: v3Factory(CHAINS.bitkub, 'kublerx'),
                event: V3_POOL_CREATED_EVENT,
                parameter: 'pool',
            }),
            startBlock: BITKUB_SWAP_START,
        },
        AggRouterJunoswap: {
            abi: AGG_ROUTER_JUNOSWAP_ABI,
            chain: 'bitkub',
            address: AGG_ROUTER_BITKUB.address,
            startBlock: AGG_ROUTER_BITKUB.startBlock,
        },
    },
})
