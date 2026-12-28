// 由 scripts/update-node-runtime.mjs 生成，不要手改。
// 远程机器上没有合适的 Node 时，machine-setup 给它配这一版官方构建，放在助手程序自己的目录里。
// 摘要来自 nodejs.org 的 SHASUMS256.txt；下载的文件对不上摘要就不用，所以可以放心换镜像下载。
export const NODE_RUNTIME = {
  version: 'v24.24.0',
  sha256: {
    'linux-x64': 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
    'linux-arm64': 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
    'darwin-arm64': 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
    'darwin-x64': '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
  },
} as const;

export type RuntimePlatform = keyof typeof NODE_RUNTIME.sha256;
