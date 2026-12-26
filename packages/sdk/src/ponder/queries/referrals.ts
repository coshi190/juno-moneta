import type { PonderClient } from '../client.js'
import type { ReferralBinding } from '../entities.js'
import { MAX_LIMIT, sel, type Page, type Row } from './internal.js'
import { fetchUserStats } from './user-stats.js'

export interface ReferredTrader {
    address: string
    points: number
    volumeUsd: number
}

export interface ReferralRewardsResult {
    referralPoints: number
    refereeCount: number
    referees: ReferredTrader[]
}

const BINDING_FIELDS = ['referee', 'referrer'] as const satisfies readonly (keyof ReferralBinding)[]

type Binding = Row<ReferralBinding, typeof BINDING_FIELDS>

export function fetchReferralBindings(
    client: PonderClient,
    { referrer }: { referrer?: string } = {}
): Promise<Binding[]> {
    return client.fetchAllPages<{ referralBindings: Page<Binding> }, Binding>(
        `query ReferralBindings($where: referralBindingFilter, $after: String) {
            referralBindings(
                where: $where
                orderBy: "boundAtTimestamp"
                orderDirection: "asc"
                limit: ${MAX_LIMIT}
                after: $after
            ) {
                pageInfo { hasNextPage endCursor }
                items { ${sel(BINDING_FIELDS)} }
            }
        }`,
        { where: { referrer: referrer?.toLowerCase() } },
        (r) => r.referralBindings
    )
}

export async function fetchReferralRewards(
    client: PonderClient,
    { chainId, referrer }: { chainId: number; referrer: string }
): Promise<ReferralRewardsResult> {
    const bindings = await fetchReferralBindings(client, { referrer })
    const referees = bindings.map((b) => b.referee.toLowerCase())
    const stats = referees.length ? await fetchUserStats(client, { chainId, users: referees }) : []
    const byAddr = new Map(stats.map((s) => [s.user.toLowerCase(), s]))
    const traders: ReferredTrader[] = referees.map((address) => {
        const s = byAddr.get(address)
        return {
            address,
            points: s?.points ?? 0,
            volumeUsd: s?.volumeUsd ?? 0,
        }
    })
    traders.sort((a, b) => b.points - a.points)
    return {
        referralPoints: Math.floor(traders.reduce((sum, r) => sum + r.points, 0) * 0.1),
        refereeCount: traders.length,
        referees: traders,
    }
}
