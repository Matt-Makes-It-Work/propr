/** Resolve planning labels only after the issue trigger has been admitted. */
export function issuePlanningStrategy(labels: readonly string[]): 'skip-plan' | 'reviewed-plan' | 'default' {
    const names = new Set(labels.map(label => label.toLowerCase()));
    if (names.has('skip-plan')) return 'skip-plan';
    if (names.has('reviewed-plan')) return 'reviewed-plan';
    return 'default';
}
