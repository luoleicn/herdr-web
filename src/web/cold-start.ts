// iPhone 主屏幕图标记的是添加图标那一刻的网址；当时停在某个 agent 页面，之后每次从图标冷启动都会回到那里。
// 从图标冷启动时一律从列表开始；刷新、浏览器里打开和应用内跳转都保持原页面。

export interface LaunchEnv {
  /** 作为主屏幕应用打开，而不是在浏览器标签页里 */
  standalone: boolean;
  /** 这次页面加载的方式：navigate、reload、back_forward */
  navType: string | undefined;
  historyLength: number;
  hash: string;
}

export function opensAtList(env: LaunchEnv): boolean {
  if (!env.standalone || env.navType !== 'navigate' || env.historyLength > 1) return false;
  return env.hash !== '' && env.hash !== '#' && env.hash !== '#/';
}

/** 在路由读取网址之前调用：需要时把网址换成列表页，不留历史记录。 */
export function openListOnColdStart(): void {
  const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  const standalone = (navigator as { standalone?: boolean }).standalone === true
    || window.matchMedia?.('(display-mode: standalone)').matches === true;
  const env = { standalone, navType: nav?.type, historyLength: history.length, hash: location.hash };
  if (opensAtList(env)) history.replaceState(history.state, '', `${location.pathname}${location.search}#/`);
}
