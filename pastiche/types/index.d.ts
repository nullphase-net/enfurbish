/** A due term as the band shows it: `<code>: <term>`, script, romanization and gloss. */
export type PasticheTerm = string

/** Whether the context carries the vocabulary: owed to the next typed prompt, given, muted (given, but the newest line says nobody reads), or none to teach. */
export type PasticheVocabulary = 'owed' | 'given' | 'muted' | 'none'

declare module 'claude-code' {
  interface PluginState {
    /**
     * `shownAt`: when a prompt last carried a pastiche line a reader saw, in epoch ms; 0 before any.
     * `briefedOn`: the local date of the brief `terms` came from, `YYYY-MM-DD`; "" before any.
     */
    pastiche: { vocabulary: PasticheVocabulary; terms: readonly PasticheTerm[]; shownAt: number; briefedOn: string }
  }
}
