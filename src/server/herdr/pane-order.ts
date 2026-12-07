/**
 * 窗格的创建顺序。herdr 在每个工作区里按创建顺序给窗格编号、关掉的编号不再使用，
 * 从 10 起用字母书写（36 进制：pA = 10 … pZ = 35，p10 = 36）。认不出的排在最后。
 */
export function paneOrdinal(paneId: string): number {
  const digits = /:p([0-9A-Za-z]+)$/.exec(paneId)?.[1];
  const n = digits ? parseInt(digits, 36) : NaN;
  return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
}
