// 只缓存成功的模块。失败的请求由调用方按页面生命周期或退避时间重试。
export const loadDetail = () => import('./pages/AgentDetail');
export const loadKatex = () => import('katex');
