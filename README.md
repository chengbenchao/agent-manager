# OpenClaw Agent Manager

🦞 基于 OpenClaw 的多 Agent 管理平台，提供可视化的 Agent 创建、管理和监控功能。

## ✨ 特性

- 🚀 **多 Agent 管理** - 创建、删除、查看 OpenClaw Agents
- 📊 **实时监控** - 查看 Agent 状态、内存使用、运行时间
- 🔐 **安全认证** - 用户名密码 + 滑块验证 + 会话管理
- 🎨 **现代化 UI** - 响应式设计，支持桌面和移动端
- 📈 **端口管理** - 可视化管理多个 Agent 端口（3000/4000/8888）

## 🏗️ 架构

```
┌─────────────────────────────────────────┐
│         Agent Manager Web UI            │
│         (3000/4000 端口)                  │
└──────────────┬──────────────────────────┘
               │
               ↓
┌─────────────────────────────────────────┐
│       OpenClaw Gateway (18789)          │
└──────────────┬──────────────────────────┘
               │
               ↓
┌─────────────────────────────────────────┐
│         Multiple Agents                 │
│  • animate  • daily  • lawyer           │
│  • admin    • mei    • guo              │
└─────────────────────────────────────────┘
```

## 📦 安装

### 前置要求

- Node.js 22+
- OpenClaw v0.9.0+
- PM2 (进程管理)

### 快速启动

```bash
# 1. 克隆项目
git clone https://github.com/YOUR_USERNAME/agent-manager.git
cd agent-manager

# 2. 安装依赖（如果有）
npm install

# 3. 启动服务
# 正式版 (3000 端口)
AGENT_MANAGER_PORT=3000 node agent-manager-server.js &

# 测试版 (4000 端口)
AGENT_MANAGER_PORT=4000 node agent-manager-server.test.js &

# 4. 使用 PM2 管理（推荐）
pm2 start agent-manager-server.js --name "agent-manager-3000" --env AGENT_MANAGER_PORT=3000
pm2 start agent-manager-server.test.js --name "agent-manager-4000" --env AGENT_MANAGER_PORT=4000
pm2 save
```

## 🌐 访问

| 服务 | 端口 | 地址 |
|------|------|------|
| 正式版 | 3000 | http://localhost:3000 |
| 测试版 | 4000 | http://localhost:4000 |
| 端口管理 | 8888 | http://localhost:8888 |

## 🔧 配置

### 环境变量

```bash
# Agent Manager 端口
AGENT_MANAGER_PORT=3000

# OpenClaw 配置路径
OPENCLAW_CONFIG=~/.openclaw/openclaw.json
```

### 安全配置

- **默认账户**: 请在首次启动时修改
- **会话超时**: 30 分钟
- **失败锁定**: 5 次失败后锁定

## 📊 端口管理系统 (8888)

提供可视化的端口监控和管理：

- 查看所有 Agent 端口状态
- 实时监控内存和 CPU 使用
- 快速启动/停止服务
- 日志查看

## 🛠️ 开发

### 项目结构

```
agent-manager/
├── agent-manager-server.js      # 正式版服务端
├── agent-manager-server.test.js # 测试版服务端
├── port-manager-server.js       # 端口管理服务
├── README.md                    # 项目文档
└── package.json                 # 项目配置（可选）
```

### 本地开发

```bash
# 启动开发服务器
npm run dev

# 运行测试
npm test

# 构建（如果有构建流程）
npm run build
```

## 📝 功能说明

### Agent 管理

- ✅ 创建新 Agent
- ✅ 删除现有 Agent
- ✅ 查看 Agent 详情
- ✅ 配置 Agent 绑定
- ✅ 重启 Agent Gateway

### 安全特性

- 🔐 用户名密码认证
- 🧩 滑块验证防机器人
- ⏱️ 30 分钟会话超时
- 🚫 防暴力破解（5 次失败锁定）

## 🤝 贡献

欢迎提交 Issue 和 Pull Request！

## 📄 许可证

MIT License

## 🔗 相关链接

- [OpenClaw 官方文档](https://docs.openclaw.ai)
- [OpenClaw GitHub](https://github.com/openclaw/openclaw)
- [ClawHub 技能市场](https://clawhub.com)

---

**Made with ❤️ for OpenClaw Community**
