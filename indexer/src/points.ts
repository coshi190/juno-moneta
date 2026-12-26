export interface UserStatVolumes {
    junoVolumeNative: number
    externalVolumeNative: number
}

export function computePoints(input: UserStatVolumes | number[]): number {
    if (Array.isArray(input)) {
        return Math.floor(input.reduce((sum, p) => sum + p, 0) * 0.1)
    }
    return Math.floor(input.junoVolumeNative / 50 + input.externalVolumeNative / 500)
}
