export declare function defaultArchiveCandidates(env?: NodeJS.ProcessEnv): string[]
export declare function extractFromAsar(path: string): string | undefined
export declare function readThemeStylesheet(options?: {
  env?: NodeJS.ProcessEnv
  candidates?: string[]
}): { css: string; source: string } | undefined
