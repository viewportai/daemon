export function allowSignal(pid: number): void;
export function clearAllowed(): void;
export function refusal(target: number): string | undefined;
export function spawnRefusal(file: string, args?: readonly string[], shell?: boolean): string | undefined;
export function install(report: (why: string) => void): void;
