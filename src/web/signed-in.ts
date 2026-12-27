// 这台手机上次是否登录着。只用来决定启动时要不要提前建立实时连接；是否已登录始终由网关判断。
const KEY = 'herdr-web:signed-in';

export function wasSignedIn(): boolean {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}

export function rememberSignedIn(signedIn: boolean): void {
  try {
    if (signedIn) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    // 存储不可用时，启动后照常等 /me 返回再连接
  }
}
