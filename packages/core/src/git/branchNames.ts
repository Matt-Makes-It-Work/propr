export function isSafeBranchName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 200 &&
    name !== 'HEAD' && !name.startsWith('-') && !name.endsWith('.') &&
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(name) && !name.includes('..') && !name.includes('@{') &&
    name.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}
