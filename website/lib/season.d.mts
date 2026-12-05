export const TET: Record<number, [number, number]>;
export type Season = 'xmas' | 'newyear' | 'lunar' | 'normal';
export function seasonFor(date?: Date): Season;
export function yearName(y: number): string;
export function greetingFor(season: Season, date?: Date): string;
