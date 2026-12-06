import { navigate } from '../router';

/** 在某个工作区新建 agent（Task 12 实现完整页面）。 */
export function NewAgent(_props: { workspaceId: string; rootPaneId: string | null }) {
  return (
    <div class="page launch">
      <div class="dh">
        <button class="back" aria-label="返回" onClick={() => navigate('#/')}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <div class="mid"><div class="t">新建 agent</div></div>
      </div>
    </div>
  );
}
