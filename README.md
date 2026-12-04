# storage-vsan-resync-priority-validator

验证 vSAN resync、故障域和 I/O 优先级。

> **重要说明：本仓库中所有 vSAN 状态均为模拟（simulated）。**
> 对象、组件、故障域、resync 进度、I/O 预算、陈旧组件与恢复事件
> 全部是内存中的数据结构，不连接、不读取、不修改任何真实 vSAN 集群。
> 本工具仅用于离线验证 resync 调度策略。

## 环境

- Node.js 24.16.0（`engines: >=24.16.0`）

## 功能

`planResync(input)`（见 `src/planner.js`）按轮次模拟组件重建：

- **输入**：故障域（含 I/O 预算）、对象及其组件（状态/进度/I/O 成本）、
  陈旧组件（含引用关系与占用空间）、恢复事件（组件失效、对象退化、
  重建暂停/恢复、预算调整，可指定生效轮次）。
- **每轮计算**：按优先级（退化对象 > 失效组件 > 低进度）排序候选组件，
  在故障域 I/O 预算内分配并发；预算耗尽的对象顺延到下一轮。
- **边界处理**：
  - 单故障域过载：需求超过预算时记录 `overloadedDomains` 并推迟部分组件；
  - 对象退化：失效组件使对象重新进入退化状态并提升优先级；
  - 重建暂停：暂停的对象不参与调度，恢复事件后重新排队；
  - 陈旧组件：属主对象重建完成且无未完成对象引用时才进入安全清理范围。
- **输出**：
  - `rounds`：每轮调度/推迟明细与各域 I/O 用量；
  - `rebuildOrder` / `completionOrder`：重建顺序与完成顺序；
  - `remainingRisk`：仍退化对象、暂停对象、待重建组件、过载域、
    陈旧组件剩余占用字节；
  - `safeCleanup` / `blockedCleanup`：可安全清理的陈旧组件及被阻塞原因。

## 示例

```js
import { planResync } from './src/planner.js';

const plan = planResync({
  faultDomains: [{ id: 'fd1', ioBudget: 2 }],
  objects: [
    {
      id: 'obj-a',
      faultDomain: 'fd1',
      degraded: true,
      components: [{ id: 'obj-a-c0', state: 'failed', progress: 0 }],
    },
  ],
  staleComponents: [
    { id: 'stale-1', objectId: 'obj-a', faultDomain: 'fd1', sizeBytes: 1024 },
  ],
  events: [{ type: 'rebuild-paused', objectId: 'obj-a', atRound: 2 }],
  progressPerRound: 50,
});

console.log(plan.rebuildOrder, plan.remainingRisk, plan.safeCleanup);
```

## 测试

```sh
node --test
```

测试覆盖：多对象并发下的预算约束、单故障域过载、组件失效事件、
重建暂停/恢复、陈旧引用阻塞清理、预算动态调整。
