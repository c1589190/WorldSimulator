## Why

现有运输以市场区为端点，路线经过延时通道后就结束。内河、沿海、跨洋和陆运接续需要先建立同一套具名节点履约与货权规则。

## What Changes

- 按市场区和商品启用实体履约，运输边、真实库存和收货地点通过稳定节点可追溯。
- 支持包含多条延时边的具名货批，在途中和中转保留货权、履约记录及约定资源。
- 分开核算设施的过境和装卸，旧开局继续使用市场区聚合。

## Capabilities

### New Capabilities

- `spatial/node-freight-fulfillment`：节点、实体履约寻路、接续和对账。

### Modified Capabilities

- `spatial/infrastructure-logistics`：按真实运输或装卸事件扣设施额度。

## Impact

影响核心物流、市场报价、库存和回合账本。本阶段使用合成局验证节点接续。船队、燃料与航次生产由水运设计下一步接入。
