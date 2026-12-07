# dsh-ajar-door

> 从外面看的那扇 —— 客户端。**它持钥匙，它发起。**

**同一个开口，从外面看。** `hatch` 是从里面看的那个小口，`door` 是从外面看的那扇。

共用约定在 [dsh-ajar-seam](https://github.com/Kihara777/dsh-ajar-seam)。

| 仓库 | 一句话 |
|---|---|
| [dsh-ajar-seam](https://github.com/Kihara777/dsh-ajar-seam) | 接缝 —— 唯一不属于任何一侧的那一个 |
| [dsh-ajar-lodge](https://github.com/Kihara777/dsh-ajar-lodge) | 门口那间小屋 —— 中继 |
| [dsh-ajar-hatch](https://github.com/Kihara777/dsh-ajar-hatch) | 从里面看的那个小口 —— 主机 |
| **dsh-ajar-door** | 从外面看的那扇 —— 客户端 |

## 它做什么

```
持钥匙     passkey,或(勾了自动登录时的)不可导出密钥
起手握手   它是发起方
运行       在浏览器里 —— **没有自己的 webui**
```

## 它不做什么

```
✗ 不掌舵             路由与转发不归它
✗ 不持有独立界面      界面属于 hatch 的面板,数据只在浏览器
```

## 它的「界面」

```
它唯一的界面是 —— **连上之后,hatch 面板里那块「客户端设置」区域**
        ↓
那块区域由 hatch 的页面渲染,而配置的保存**只发生在浏览器里**
        ↓
未建立连接时,它不可见
```

**所以「界面在 hatch 那边」和「数据在浏览器这边」同时成立。**
**这两件事不矛盾，而是分工。**

## 状态

**骨架期。** 旧的 `dsh-webauthn-client` 冻结不动（那一份只有接口约定，没有代码），
迁过来的账记在 [seam 的 MIGRATION.md](https://github.com/Kihara777/dsh-ajar-seam/blob/main/docs/MIGRATION.md)。
