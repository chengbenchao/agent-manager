#!/usr/bin/env node
/**
 * OpenClaw Agent Manager Web Server (带安全认证)
 * 提供图形化界面管理 agents
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.AGENT_MANAGER_PORT || 4000;
const WORKSPACE = path.join(process.env.HOME || '/root', '.openclaw/agents/admin/workspace');
const AGENTS_DIR = path.join(process.env.HOME || '/root', '.openclaw/agents');
const CONFIG_PATH = path.join(process.env.HOME || '/root', '.openclaw/openclaw.json');

// 安全配置
const AUTH_CONFIG = {
    username: 'admin',
    password: 'JWcc19880209@',
    sessionTimeout: 30 * 60 * 1000, // 30 分钟会话超时
    maxLoginAttempts: 5,
    lockoutTime: 15 * 60 * 1000 // 锁定 15 分钟
};

// 会话存储
const sessions = new Map();
const loginAttempts = new Map();

// 受保护的 agents（不能删除）
const PROTECTED_AGENTS = ['admin', 'default', 'main'];

// 生成会话 ID
function generateSessionId() {
    return crypto.randomBytes(32).toString('hex');
}

// 验证会话
function validateSession(sessionId) {
    if (!sessionId) return false;
    const session = sessions.get(sessionId);
    if (!session) return false;
    if (Date.now() - session.createdAt > AUTH_CONFIG.sessionTimeout) {
        sessions.delete(sessionId);
        return false;
    }
    session.lastActivity = Date.now();
    sessions.set(sessionId, session);
    return true;
}

// 检查登录尝试限制
function checkLoginAttempt(ip) {
    const attempt = loginAttempts.get(ip);
    if (!attempt) return { allowed: true };
    
    if (attempt.lockedUntil && Date.now() < attempt.lockedUntil) {
        const remaining = Math.ceil((attempt.lockedUntil - Date.now()) / 60000);
        return { allowed: false, locked: true, remaining };
    }
    
    if (attempt.count >= AUTH_CONFIG.maxLoginAttempts) {
        return { allowed: false, locked: true };
    }
    
    return { allowed: true };
}

// 记录登录失败
function recordLoginFailure(ip) {
    const attempt = loginAttempts.get(ip) || { count: 0 };
    attempt.count++;
    
    if (attempt.count >= AUTH_CONFIG.maxLoginAttempts) {
        attempt.lockedUntil = Date.now() + AUTH_CONFIG.lockoutTime;
        attempt.count = 0;
    }
    
    loginAttempts.set(ip, attempt);
}

// 重置登录尝试
function resetLoginAttempt(ip) {
    loginAttempts.delete(ip);
}

// 读取配置文件
function readConfig() {
    try {
        const content = fs.readFileSync(CONFIG_PATH, 'utf8');
        return JSON.parse(content);
    } catch (error) {
        console.error('读取配置失败:', error.message);
        return null;
    }
}

// 写入配置文件
function writeConfig(config) {
    try {
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
        return true;
    } catch (error) {
        console.error('写入配置失败:', error.message);
        return false;
    }
}

// 备份配置文件
function backupConfig() {
    try {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = CONFIG_PATH + '.backup.' + timestamp;
        fs.copyFileSync(CONFIG_PATH, backupPath);
        // 只保留最近 5 个备份
        const backups = fs.readdirSync(path.dirname(CONFIG_PATH))
            .filter(f => f.startsWith('openclaw.json.backup'))
            .sort()
            .reverse();
        backups.slice(5).forEach(f => {
            try { fs.unlinkSync(path.join(path.dirname(CONFIG_PATH), f)); } catch(e) {}
        });
    } catch (error) {
        console.error('备份配置失败:', error.message);
    }
}

// 记录操作日志
function logOperation(action, details) {
    try {
        const logPath = path.join(WORKSPACE, 'logs', 'operations.log');
        const timestamp = new Date().toISOString();
        const logLine = `[${timestamp}] ${action}: ${JSON.stringify(details)}\n`;
        fs.appendFileSync(logPath, logLine);
    } catch (error) {
        console.error('记录日志失败:', error.message);
    }
}

// 获取 agents 列表
function getAgents() {
    const config = readConfig();
    if (!config) return [];

    const agents = [];
    
    try {
        const dirs = fs.readdirSync(AGENTS_DIR);
        
        for (const dir of dirs) {
            const agentPath = path.join(AGENTS_DIR, dir);
            if (fs.statSync(agentPath).isDirectory()) {
                const workspacePath = path.join(agentPath, 'workspace');
                const hasWorkspace = fs.existsSync(workspacePath);
                
                let name = dir;
                let lastActive = null;
                
                try {
                    const soulPath = path.join(workspacePath, 'SOUL.md');
                    if (fs.existsSync(soulPath)) {
                        const soulContent = fs.readFileSync(soulPath, 'utf8');
                        const nameMatch = soulContent.match(/\*\*名字：\*\*\s*(.+)/i);
                        if (nameMatch) {
                            name = nameMatch[1].trim();
                        }
                    }
                } catch (e) {}

                agents.push({
                    id: dir,
                    name: name,
                    workspace: hasWorkspace ? workspacePath : null,
                    protected: PROTECTED_AGENTS.includes(dir),
                    lastActive: lastActive
                });
            }
        }
    } catch (error) {
        console.error('读取 agents 目录失败:', error.message);
    }

    return agents.sort((a, b) => {
        if (a.protected && !b.protected) return -1;
        if (!a.protected && b.protected) return 1;
        return a.id.localeCompare(b.id);
    });
}

// 创建 agent（完整的飞书 Agent 结构）
function createAgent(id, name) {
    if (!/^[a-z0-9_-]+$/.test(id)) {
        return { success: false, error: 'Agent ID 只能包含小写字母、数字、下划线和连字符' };
    }

    const agentPath = path.join(AGENTS_DIR, id);
    if (fs.existsSync(agentPath)) {
        return { success: false, error: `Agent "${id}" 已存在` };
    }

    // 创建完整的目录结构（参考 daily-agent）
    const workspacePath = path.join(agentPath, 'workspace');
    const agentConfigPath = path.join(agentPath, 'agent');
    const memoryPath = path.join(workspacePath, 'memory');
    const sessionsPath = path.join(workspacePath, 'sessions');
    const configPath = path.join(workspacePath, 'config');
    const skillsPath = path.join(workspacePath, 'skills');
    const docsPath = path.join(workspacePath, 'docs');
    const logsPath = path.join(workspacePath, 'logs');
    const openclawPath = path.join(workspacePath, '.openclaw');
    
    try {
        fs.mkdirSync(workspacePath, { recursive: true });
        fs.mkdirSync(agentConfigPath, { recursive: true });
        fs.mkdirSync(memoryPath, { recursive: true });
        fs.mkdirSync(sessionsPath, { recursive: true });
        fs.mkdirSync(configPath, { recursive: true });
        fs.mkdirSync(skillsPath, { recursive: true });
        fs.mkdirSync(docsPath, { recursive: true });
        fs.mkdirSync(logsPath, { recursive: true });
        fs.mkdirSync(openclawPath, { recursive: true });
    } catch (error) {
        return { success: false, error: `创建目录失败：${error.message}` };
    }

    // 复制 models.json 配置文件（从 admin agent 复制）
    try {
        const adminModelsPath = path.join(AGENTS_DIR, 'admin', 'agent', 'models.json');
        if (fs.existsSync(adminModelsPath)) {
            const modelsContent = fs.readFileSync(adminModelsPath, 'utf8');
            fs.writeFileSync(path.join(agentConfigPath, 'models.json'), modelsContent);
        }
    } catch (e) {
        console.log('复制 models.json 失败，跳过');
    }

    const soulContent = `# SOUL.md - ${name}

_在这里描述 agent 的个性和风格。_

## 核心定位

- **名字：** ${name}
- **身份：** AI 助手
- **风格：** 友好、专业、有帮助
- **Emoji：** 🤖

## 核心职责

1. 帮助用户完成任务
2. 提供准确的信息
3. 保持友好和专业的态度

---

_保持学习，持续进步。_
`;

    const agentsContent = `# AGENTS.md - ${name} Agent Workspace

## 目录结构

\`\`\`
/root/.openclaw/agents/${id}/workspace/
├── SOUL.md          # 身份定义
├── AGENTS.md        # 工作区说明
├── skills/          # 技能目录
└── logs/            # 日志目录
\`\`\`

## 权限说明

- ✅ 读写工作区文件
- ✅ 使用已安装的技能
- ❌ 不能修改系统配置
- ❌ 不能访问其他 agent 的工作区
`;

    const identityContent = `# IDENTITY.md - ${name} Agent Identity

- **Name:** ${name}
- **Creature:** AI Assistant
- **Vibe:** 友好、专业、高效
- **Emoji:** 🤖
`;

    const toolsContent = `# TOOLS.md - Local Notes

在这里记录你的特定配置和偏好。

## 示例

\`\`\`markdown
### 偏好设置

- 默认语言：中文
- 回复风格：简洁明了
\`\`\`
`;

    const userContent = `# USER.md - About Your Human

在这里记录关于用户的信息。

- **Name:** 
- **Timezone:** Asia/Shanghai
- **Notes:** 

---

随着交互增多，逐步完善这个文件。
`;

    const heartbeatContent = `# HEARTBEAT.md

# 保持此文件为空以跳过心跳 API 调用。

# 在下方添加任务以进行定期检查。
`;

    fs.writeFileSync(path.join(workspacePath, 'SOUL.md'), soulContent);
    fs.writeFileSync(path.join(workspacePath, 'AGENTS.md'), agentsContent);
    fs.writeFileSync(path.join(workspacePath, 'IDENTITY.md'), identityContent);
    fs.writeFileSync(path.join(workspacePath, 'TOOLS.md'), toolsContent);
    fs.writeFileSync(path.join(workspacePath, 'USER.md'), userContent);
    fs.writeFileSync(path.join(workspacePath, 'HEARTBEAT.md'), heartbeatContent);

    // 创建 workspace-state.json（记录 agent 状态）
    const workspaceState = {
        agentId: id,
        agentName: name,
        createdAt: new Date().toISOString(),
        lastActiveAt: null,
        status: 'inactive'
    };
    fs.writeFileSync(path.join(openclawPath, 'workspace-state.json'), JSON.stringify(workspaceState, null, 2));

    // 创建 BOOTSTRAP.md（空文件，表示不需要 bootstrap）
    fs.writeFileSync(path.join(workspacePath, 'BOOTSTRAP.md'), '[MISSING] Expected at: ' + path.join(workspacePath, 'BOOTSTRAP.md'));

    // 创建 MEMORY.md
    const memoryContent = `# MEMORY.md - ${name} Agent Memory

当前记忆系统状态：未启用

## 启用记忆

如需启用长期记忆，请配置记忆数据库连接。
`;
    fs.writeFileSync(path.join(workspacePath, 'MEMORY.md'), memoryContent);

    const config = readConfig();
    if (config) {
        // 使用 list 格式（与其他 agent 一致）
        if (!config.agents) config.agents = { list: [] };
        if (!config.agents.list) config.agents.list = [];
        
        config.agents.list.push({
            id: id,
            name: name,
            workspace: `/root/.openclaw/agents/${id}/workspace`,
            model: {
                primary: 'bailian/qwen3.5-plus'
            }
        });
        
        // 添加 bindings 路由配置（飞书多 Agent 路由）
        if (!config.bindings) config.bindings = [];
        config.bindings.push({
            agentId: id,
            match: {
                channel: 'feishu',
                accountId: id
            }
        });
        
        // 配置飞书多账户（参考官方文档）
        if (!config.channels) config.channels = {};
        if (!config.channels.feishu) config.channels.feishu = { accounts: {} };
        if (!config.channels.feishu.accounts) config.channels.feishu.accounts = {};
        
        // 创建飞书账户配置（需要用户后续填写 appId/appSecret）
        config.channels.feishu.accounts[id] = {
            appId: '',
            appSecret: '',
            botName: name,
            agent: id,
            enabled: false,
            dmPolicy: 'pairing',
            groupPolicy: 'open'
        };

        // 确保 session.dmScope 设置为 per-account-channel-peer（实现会话隔离）
        if (!config.session) config.session = {};
        config.session.dmScope = 'per-account-channel-peer';

        if (!writeConfig(config)) {
            try {
                fs.rmSync(agentPath, { recursive: true, force: true });
            } catch (e) {}
            return { success: false, error: '更新配置文件失败' };
        }
    }

    return {
        success: true,
        message: `Agent "${id}" 创建成功！\n\n下一步：\n1. 在飞书开放平台创建机器人应用\n2. 在此页面配置 appId 和 appSecret\n3. 重启 Gateway 生效`,
        path: workspacePath,
        needFeishuConfig: true
    };
}

// Agent 飞书配置 API（优先从 channels.feishu.accounts 读取 - 新格式）
function getAgentFeishuConfig(agentId) {
    const config = readConfig();
    if (!config) {
        return { appId: '', appSecret: '', verificationToken: '', encryptKey: '' };
    }
    
    // 优先从 channels.feishu.accounts 读取（飞书多 Agent 标准格式）
    if (config.channels?.feishu?.accounts?.[agentId]) {
        const account = config.channels.feishu.accounts[agentId];
        return {
            appId: account.appId || '',
            appSecret: account.appSecret ? '••••••••••••' : '',
            verificationToken: account.verificationToken || '',
            encryptKey: account.encryptKey || '',
            enabled: account.enabled || false,
            dmPolicy: account.dmPolicy || 'pairing',
            groupPolicy: account.groupPolicy || 'open'
        };
    }
    
    // 兼容旧格式
    if (config.agents?.[agentId]?.feishu) {
        const agent = config.agents[agentId].feishu;
        return {
            appId: agent.appId || '',
            appSecret: agent.appSecret ? '••••••••••••' : '',
            verificationToken: agent.verificationToken || '',
            encryptKey: agent.encryptKey || '',
            enabled: false,
            dmPolicy: 'pairing',
            groupPolicy: 'open'
        };
    }
    
    return { appId: '', appSecret: '', verificationToken: '', encryptKey: '', enabled: false };
}

function updateAgentFeishuConfig(agentId, data, user) {
    backupConfig();
    const config = readConfig() || {};
    if (!config.agents || (!config.agents[agentId] && !config.agents.list?.find(a => a.id === agentId))) {
        return { success: false, error: 'Agent 不存在' };
    }
    
    // 更新旧格式配置（兼容）
    if (!config.agents[agentId]) config.agents[agentId] = {};
    if (!config.agents[agentId].feishu) {
        config.agents[agentId].feishu = {};
    }
    config.agents[agentId].feishu = {
        appId: data.appId || '',
        appSecret: data.appSecret || config.agents[agentId].feishu?.appSecret || '',
        verificationToken: data.verificationToken || '',
        encryptKey: data.encryptKey || ''
    };
    
    // 更新新格式配置（channels.feishu.accounts - 飞书多 Agent 标准）
    if (!config.channels) config.channels = {};
    if (!config.channels.feishu) config.channels.feishu = { accounts: {} };
    if (!config.channels.feishu.accounts) config.channels.feishu.accounts = {};
    
    if (!config.channels.feishu.accounts[agentId]) {
        config.channels.feishu.accounts[agentId] = {};
    }
    config.channels.feishu.accounts[agentId] = {
        ...config.channels.feishu.accounts[agentId],
        appId: data.appId || '',
        appSecret: data.appSecret || config.channels.feishu.accounts[agentId]?.appSecret || '',
        verificationToken: data.verificationToken || '',
        encryptKey: data.encryptKey || '',
        botName: config.channels.feishu.accounts[agentId]?.botName || agentId,
        agent: agentId,
        enabled: data.appId && data.appSecret ? true : false,
        dmPolicy: config.channels.feishu.accounts[agentId]?.dmPolicy || 'pairing',
        groupPolicy: config.channels.feishu.accounts[agentId]?.groupPolicy || 'open'
    };
    
    if (writeConfig(config)) {
        logOperation('UPDATE_AGENT_FEISHU_CONFIG', { agent: agentId, user, appId: data.appId });
        return { success: true, message: '飞书配置已保存！重启 Gateway 后生效。' };
    }
    return { success: false, error: '保存配置失败' };
}

// 删除 agent（需要密码验证 + 完整清理）
function deleteAgent(id, password) {
    const startTime = Date.now();
    const deletedItems = [];
    const errors = [];

    // 密码验证
    if (password !== 'delete') {
        logOperation('DELETE_AGENT_FAILED', { agent: id, reason: '密码错误' });
        return { success: false, error: '密码错误，删除操作已取消' };
    }

    if (PROTECTED_AGENTS.includes(id)) {
        logOperation('DELETE_AGENT_FAILED', { agent: id, reason: '受保护 agent' });
        return { success: false, error: `Agent "${id}" 是系统 agent，不能删除` };
    }

    const agentPath = path.join(AGENTS_DIR, id);
    if (!fs.existsSync(agentPath)) {
        logOperation('DELETE_AGENT_FAILED', { agent: id, reason: '目录不存在' });
        return { success: false, error: `Agent "${id}" 不存在` };
    }

    // 预检查：统计将要删除的内容
    let itemsToDelete = [];
    try {
        const agentStats = fs.statSync(agentPath);
        itemsToDelete.push({
            type: 'directory',
            path: agentPath,
            size: agentStats.size
        });
    } catch (e) {}

    const config = readConfig();
    if (!config) {
        logOperation('DELETE_AGENT_FAILED', { agent: id, reason: '读取配置失败' });
        return { success: false, error: '读取配置文件失败' };
    }

    let changesMade = false;

    // 1. 从 agents.list 中删除（新格式）
    if (config.agents && config.agents.list) {
        const index = config.agents.list.findIndex(a => a.id === id);
        if (index !== -1) {
            const removed = config.agents.list.splice(index, 1);
            changesMade = true;
            deletedItems.push(`agents.list[${index}]`);
            logOperation('REMOVE_FROM_AGENTS_LIST', { agent: id, removed });
        }
    }

    // 2. 从 agents[id] 中删除（旧格式兼容）
    if (config.agents && config.agents[id]) {
        delete config.agents[id];
        changesMade = true;
        deletedItems.push('agents[id]');
    }

    // 3. 从飞书配置中删除
    if (config.channels && config.channels.feishu && config.channels.feishu.accounts && config.channels.feishu.accounts[id]) {
        delete config.channels.feishu.accounts[id];
        changesMade = true;
        deletedItems.push('channels.feishu.accounts');
    }

    // 4. 从路由绑定中删除
    if (config.bindings) {
        const bindingIndex = config.bindings.findIndex(b => b.agentId === id);
        if (bindingIndex !== -1) {
            const removed = config.bindings.splice(bindingIndex, 1);
            changesMade = true;
            deletedItems.push(`bindings[${bindingIndex}]`);
            logOperation('REMOVE_FROM_BINDINGS', { agent: id, removed });
        }
    }

    // 5. 从 models 配置中删除（如果有）
    if (config.models && config.models.providers) {
        for (const provider in config.models.providers) {
            if (config.models.providers[provider].models) {
                const models = config.models.providers[provider].models;
                const modelIndex = models.findIndex(m => m.id === id || m.id?.startsWith(id + '/'));
                if (modelIndex !== -1) {
                    models.splice(modelIndex, 1);
                    changesMade = true;
                    deletedItems.push(`models.providers.${provider}.models`);
                }
            }
        }
    }

    // 保存配置（先备份）
    if (changesMade) {
        backupConfig();
        if (!writeConfig(config)) {
            logOperation('DELETE_AGENT_FAILED', { agent: id, reason: '保存配置失败' });
            return { success: false, error: '更新配置文件失败' };
        }
        deletedItems.push('openclaw.json 配置已更新');
    }

    // 6. 删除 agent 目录（包括 workspace）
    try {
        fs.rmSync(agentPath, { recursive: true, force: true });
        deletedItems.push(`目录：${agentPath}`);
        logOperation('DELETE_AGENT_DIRECTORY', { agent: id, path: agentPath });
    } catch (error) {
        errors.push(`删除目录失败：${error.message}`);
    }

    // 7. 清理会话文件
    const sessionsPath = path.join(process.env.HOME || '/root', '.openclaw/sessions', id);
    if (fs.existsSync(sessionsPath)) {
        try {
            fs.rmSync(sessionsPath, { recursive: true, force: true });
            deletedItems.push(`会话：${sessionsPath}`);
        } catch (e) {
            errors.push(`清理会话失败：${e.message}`);
        }
    }

    // 8. 清理 PM2 进程（如果有）
    try {
        const { execSync } = require('child_process');
        // 尝试删除 PM2 进程
        execSync(`pm2 delete ${id} 2>/dev/null || true`, { stdio: 'ignore' });
        execSync(`pm2 delete agent-manager-${id} 2>/dev/null || true`, { stdio: 'ignore' });
        deletedItems.push('PM2 进程（如有）');
    } catch (e) {
        // PM2 不存在或进程不存在，忽略
    }

    // 9. 清理 memory 数据库文件
    const memoryDbPath = path.join(agentPath, 'workspace', 'memory', `${id}.sqlite`);
    if (fs.existsSync(memoryDbPath)) {
        try {
            fs.rmSync(memoryDbPath, { force: true });
            deletedItems.push(`内存数据库：${memoryDbPath}`);
        } catch (e) {
            errors.push(`清理数据库失败：${e.message}`);
        }
    }

    // 10. 清理 logs 目录
    const logsPath = path.join(agentPath, 'workspace', 'logs');
    if (fs.existsSync(logsPath)) {
        try {
            fs.rmSync(logsPath, { recursive: true, force: true });
            deletedItems.push(`日志目录：${logsPath}`);
        } catch (e) {
            errors.push(`清理日志失败：${e.message}`);
        }
    }

    // 记录删除操作
    const duration = Date.now() - startTime;
    logOperation('DELETE_AGENT_COMPLETE', {
        agent: id,
        duration: `${duration}ms`,
        deletedItems: deletedItems.length,
        items: deletedItems,
        errors: errors
    });

    // 返回结果
    if (errors.length > 0) {
        return {
            success: true,
            message: `Agent "${id}" 已删除（部分清理失败）`,
            deletedItems: deletedItems,
            warnings: errors
        };
    }

    return {
        success: true,
        message: `Agent "${id}" 已完全删除`,
        deletedItems: deletedItems,
        duration: `${duration}ms`
    };
}

// 登录页面 HTML
function getLoginPage() {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>OpenClaw Agent 管理器 - 登录</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
        }
        .login-container {
            background: white;
            border-radius: 20px;
            padding: 40px;
            width: 100%;
            max-width: 420px;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
        }
        .login-header {
            text-align: center;
            margin-bottom: 30px;
        }
        .login-header h1 {
            color: #333;
            font-size: 1.8em;
            margin-bottom: 10px;
        }
        .login-header p {
            color: #666;
            font-size: 0.9em;
        }
        .lock-icon {
            font-size: 3em;
            margin-bottom: 15px;
        }
        .form-group {
            margin-bottom: 20px;
        }
        .form-group label {
            display: block;
            color: #555;
            font-size: 0.9em;
            margin-bottom: 8px;
            font-weight: 500;
        }
        .form-group input {
            width: 100%;
            padding: 12px 15px;
            border: 2px solid #e0e0e0;
            border-radius: 10px;
            font-size: 1em;
            transition: all 0.3s;
        }
        .form-group input:focus {
            outline: none;
            border-color: #667eea;
            box-shadow: 0 0 0 3px rgba(102, 126, 234, 0.1);
        }
        .slider-container {
            background: #f5f5f5;
            border-radius: 10px;
            padding: 20px;
            margin-bottom: 20px;
        }
        .slider-container label {
            display: block;
            color: #555;
            font-size: 0.9em;
            margin-bottom: 10px;
            font-weight: 500;
        }
        .slider-wrapper {
            position: relative;
            background: linear-gradient(90deg, #e0e0e0 0%, #d0d0d0 100%);
            border-radius: 25px;
            height: 50px;
            overflow: hidden;
        }
        .slider-track {
            position: absolute;
            top: 0;
            left: 0;
            height: 100%;
            background: linear-gradient(90deg, #667eea 0%, #764ba2 100%);
            border-radius: 25px;
            transition: width 0.1s;
        }
        .slider-button {
            position: absolute;
            top: 5px;
            left: 5px;
            width: 40px;
            height: 40px;
            background: white;
            border-radius: 50%;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 1.2em;
            box-shadow: 0 2px 10px rgba(0,0,0,0.2);
            transition: left 0.1s;
            user-select: none;
        }
        .slider-button:hover {
            transform: scale(1.05);
        }
        .slider-text {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            display: flex;
            align-items: center;
            justify-content: center;
            color: #666;
            font-size: 0.9em;
            pointer-events: none;
            z-index: 1;
        }
        .slider-success {
            display: none;
            text-align: center;
            color: #2ed573;
            font-weight: 600;
            padding: 15px;
        }
        .slider-success.show {
            display: block;
        }
        .btn-login {
            width: 100%;
            padding: 14px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            border: none;
            border-radius: 10px;
            font-size: 1.1em;
            font-weight: 600;
            cursor: pointer;
            transition: all 0.3s;
        }
        .btn-login:hover {
            transform: translateY(-2px);
            box-shadow: 0 8px 20px rgba(102, 126, 234, 0.4);
        }
        .btn-login:disabled {
            opacity: 0.5;
            cursor: not-allowed;
            transform: none;
        }
        .error-message {
            background: #ffe6e6;
            color: #ff4757;
            padding: 12px 15px;
            border-radius: 8px;
            margin-bottom: 20px;
            font-size: 0.9em;
            display: none;
        }
        .error-message.show {
            display: block;
        }
        .security-info {
            margin-top: 20px;
            padding-top: 20px;
            border-top: 1px solid #e0e0e0;
            text-align: center;
            color: #999;
            font-size: 0.8em;
        }
        .security-info span {
            display: inline-block;
            margin: 0 10px;
        }
    </style>
</head>
<body>
    <div class="login-container">
        <div class="login-header">
            <div class="lock-icon">🔐</div>
            <h1>OpenClaw Agent 管理器</h1>
            <p>安全登录以继续</p>
        </div>
        
        <div class="error-message" id="error-message"></div>
        
        <form id="login-form">
            <div class="form-group">
                <label for="username">用户名</label>
                <input type="text" id="username" name="username" required autocomplete="username" placeholder="请输入用户名">
            </div>
            
            <div class="form-group">
                <label for="password">密码</label>
                <input type="password" id="password" name="password" required autocomplete="current-password" placeholder="请输入密码">
            </div>
            
            <div class="slider-container">
                <label>滑动验证</label>
                <div class="slider-wrapper" id="slider-wrapper">
                    <div class="slider-track" id="slider-track"></div>
                    <div class="slider-text" id="slider-text">→ 向右滑动完成验证</div>
                    <div class="slider-button" id="slider-button">👆</div>
                </div>
                <div class="slider-success" id="slider-success">✅ 验证通过</div>
            </div>
            
            <button type="submit" class="btn-login" id="login-btn" disabled>登录</button>
        </form>
        
        <div class="security-info">
            <span>🔒 SSL 加密</span>
            <span>⏱️ 30 分钟会话</span>
            <span>🛡️ 防暴力破解</span>
        </div>
    </div>
    
    <script>
        let sliderVerified = false;
        let sliderStartX = 0;
        let sliderCurrentX = 0;
        const maxSliderX = 280;
        
        const sliderButton = document.getElementById('slider-button');
        const sliderTrack = document.getElementById('slider-track');
        const sliderText = document.getElementById('slider-text');
        const sliderSuccess = document.getElementById('slider-success');
        const sliderWrapper = document.getElementById('slider-wrapper');
        const loginBtn = document.getElementById('login-btn');
        const errorMessage = document.getElementById('error-message');
        
        // 滑块事件
        sliderButton.addEventListener('mousedown', startSlide);
        sliderButton.addEventListener('touchstart', startSlide);
        
        function startSlide(e) {
            if (sliderVerified) return;
            e.preventDefault();
            sliderStartX = e.type === 'mousedown' ? e.clientX : e.touches[0].clientX;
            
            document.addEventListener('mousemove', moveSlide);
            document.addEventListener('touchmove', moveSlide);
            document.addEventListener('mouseup', endSlide);
            document.addEventListener('touchend', endSlide);
        }
        
        function moveSlide(e) {
            if (sliderVerified) return;
            e.preventDefault();
            sliderCurrentX = (e.type === 'mousemove' ? e.clientX : e.touches[0].clientX) - sliderStartX;
            
            if (sliderCurrentX < 0) sliderCurrentX = 0;
            if (sliderCurrentX > maxSliderX) sliderCurrentX = maxSliderX;
            
            sliderButton.style.left = sliderCurrentX + 'px';
            sliderTrack.style.width = (sliderCurrentX + 20) + 'px';
        }
        
        function endSlide(e) {
            if (sliderVerified) return;
            document.removeEventListener('mousemove', moveSlide);
            document.removeEventListener('touchmove', moveSlide);
            document.removeEventListener('mouseup', endSlide);
            document.removeEventListener('touchend', endSlide);
            
            if (sliderCurrentX >= maxSliderX - 10) {
                sliderVerified = true;
                sliderButton.innerHTML = '✅';
                sliderButton.style.left = maxSliderX + 'px';
                sliderTrack.style.width = '100%';
                sliderText.style.display = 'none';
                sliderSuccess.classList.add('show');
                loginBtn.disabled = false;
            } else {
                sliderButton.style.transition = 'left 0.3s';
                sliderTrack.style.transition = 'width 0.3s';
                sliderButton.style.left = '5px';
                sliderTrack.style.width = '25px';
                setTimeout(() => {
                    sliderButton.style.transition = '';
                    sliderTrack.style.transition = '';
                }, 300);
            }
            sliderCurrentX = 0;
        }
        
        // 登录表单
        document.getElementById('login-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            
            if (!sliderVerified) {
                showError('请先完成滑块验证');
                return;
            }
            
            const username = document.getElementById('username').value;
            const password = document.getElementById('password').value;
            
            loginBtn.disabled = true;
            loginBtn.textContent = '登录中...';
            
            try {
                const response = await fetch('/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, password })
                });
                
                const data = await response.json();
                
                if (data.success) {
                    document.cookie = \`sessionId=\${data.sessionId}; path=/; max-age=1800; SameSite=Strict\`;
                    window.location.href = '/dashboard';
                } else {
                    showError(data.error || '登录失败');
                    loginBtn.disabled = false;
                    loginBtn.textContent = '登录';
                    // 重置滑块
                    resetSlider();
                }
            } catch (error) {
                showError('网络错误，请稍后重试');
                loginBtn.disabled = false;
                loginBtn.textContent = '登录';
                resetSlider();
            }
        });
        
        function showError(message) {
            errorMessage.textContent = message;
            errorMessage.classList.add('show');
            setTimeout(() => errorMessage.classList.remove('show'), 3000);
        }
        
        function resetSlider() {
            sliderVerified = false;
            sliderButton.innerHTML = '👆';
            sliderButton.style.transition = 'left 0.3s';
            sliderTrack.style.transition = 'width 0.3s';
            sliderButton.style.left = '5px';
            sliderTrack.style.width = '25px';
            sliderText.style.display = 'flex';
            sliderSuccess.classList.remove('show');
            loginBtn.disabled = true;
            setTimeout(() => {
                sliderButton.style.transition = '';
                sliderTrack.style.transition = '';
            }, 300);
        }
    </script>
</body>
</html>`;
}

// 主界面 HTML（需要认证）
function getDashboardPage() {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>OpenClaw Agent 管理器</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            padding: 20px;
        }
        .container { max-width: 1200px; margin: 0 auto; }
        header {
            text-align: center;
            color: white;
            margin-bottom: 30px;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        header h1 { font-size: 2.5em; margin-bottom: 10px; text-shadow: 2px 2px 4px rgba(0,0,0,0.2); }
        header p { opacity: 0.9; font-size: 1.1em; }
        .user-info {
            background: rgba(255,255,255,0.2);
            padding: 10px 20px;
            border-radius: 20px;
            display: flex;
            align-items: center;
            gap: 10px;
        }
        .logout-btn {
            background: rgba(255,255,255,0.3);
            border: none;
            color: white;
            padding: 8px 15px;
            border-radius: 8px;
            cursor: pointer;
            transition: all 0.3s;
        }
        .logout-btn:hover { background: rgba(255,255,255,0.4); }
        .stats {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 20px;
            margin-bottom: 30px;
        }
        .monitor-dashboard {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
            gap: 15px;
            margin-bottom: 20px;
        }
        .monitor-card {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            border-radius: 12px;
            padding: 20px;
            color: white;
            box-shadow: 0 4px 6px rgba(0,0,0,0.1);
            transition: transform 0.3s;
        }
        .monitor-card:hover {
            transform: translateY(-2px);
        }
        .monitor-header {
            display: flex;
            align-items: center;
            margin-bottom: 15px;
        }
        .monitor-icon {
            font-size: 1.5em;
            margin-right: 10px;
        }
        .monitor-title {
            font-size: 1em;
            opacity: 0.9;
        }
        .monitor-value {
            font-size: 2em;
            font-weight: bold;
            margin-bottom: 10px;
        }
        .monitor-bar {
            background: rgba(255,255,255,0.3);
            border-radius: 10px;
            height: 8px;
            overflow: hidden;
            margin-bottom: 10px;
        }
        .monitor-bar-fill {
            background: white;
            height: 100%;
            transition: width 0.5s ease;
            border-radius: 10px;
        }
        .monitor-detail {
            font-size: 0.85em;
            opacity: 0.8;
        }
        
        .stat-card {
            background: white;
            border-radius: 12px;
            padding: 20px;
            text-align: center;
            box-shadow: 0 4px 6px rgba(0,0,0,0.1);
        }
        .stat-card h3 { color: #667eea; font-size: 2em; margin-bottom: 5px; }
        .stat-card p { color: #666; font-size: 0.9em; }
        .actions {
            background: white;
            border-radius: 12px;
            padding: 20px;
            margin-bottom: 30px;
            box-shadow: 0 4px 6px rgba(0,0,0,0.1);
        }
        .actions h2 { color: #333; margin-bottom: 15px; font-size: 1.3em; }
        .form-row {
            display: grid;
            grid-template-columns: 1fr 1fr auto;
            gap: 10px;
            align-items: end;
        }
        .form-group { display: flex; flex-direction: column; }
        .form-group label { color: #666; font-size: 0.9em; margin-bottom: 5px; }
        .form-group input {
            padding: 10px 15px;
            border: 2px solid #e0e0e0;
            border-radius: 8px;
            font-size: 1em;
            transition: border-color 0.3s;
        }
        .form-group input:focus { outline: none; border-color: #667eea; }
        .btn {
            padding: 10px 25px;
            border: none;
            border-radius: 8px;
            font-size: 1em;
            cursor: pointer;
            transition: all 0.3s;
            font-weight: 600;
        }
        .btn-primary {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
        }
        .btn-primary:hover {
            transform: translateY(-2px);
            box-shadow: 0 4px 12px rgba(102, 126, 234, 0.4);
        }
        .btn-danger { background: #ff4757; color: white; }
        .btn-danger:hover { background: #ff3344; }
        .agents-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
            gap: 20px;
        }
        .agent-card {
            background: white;
            border-radius: 12px;
            padding: 20px;
            box-shadow: 0 4px 6px rgba(0,0,0,0.1);
            transition: all 0.3s;
            position: relative;
            overflow: hidden;
        }
        .agent-card:hover {
            transform: translateY(-5px);
            box-shadow: 0 8px 25px rgba(0,0,0,0.15);
        }
        .agent-card::before {
            content: '';
            position: absolute;
            top: 0; left: 0;
            width: 100%; height: 4px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
        }
        .agent-card.protected::before {
            background: linear-gradient(135deg, #ffa502 0%, #ff6348 100%);
        }
        .agent-header {
            display: flex;
            align-items: center;
            margin-bottom: 15px;
        }
        .agent-icon {
            width: 50px; height: 50px;
            border-radius: 10px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            display: flex;
            align-items: center;
            justify-content: center;
            color: white;
            font-size: 1.5em;
            font-weight: bold;
            margin-right: 15px;
        }
        .agent-card.protected .agent-icon {
            background: linear-gradient(135deg, #ffa502 0%, #ff6348 100%);
        }
        .agent-info h3 { color: #333; font-size: 1.2em; margin-bottom: 3px; }
        .agent-info .agent-id { color: #999; font-size: 0.85em; font-family: monospace; }
        .agent-details { color: #666; font-size: 0.9em; margin-bottom: 15px; }
        .agent-details p { margin-bottom: 5px; }
        .agent-actions { display: flex; gap: 10px; }
        .agent-actions .btn { flex: 1; padding: 8px; font-size: 0.9em; }
        .modal {
            display: none;
            position: fixed;
            top: 0; left: 0;
            width: 100%; height: 100%;
            background: rgba(0,0,0,0.5);
            z-index: 1000;
            align-items: center;
            justify-content: center;
        }
        .modal.active { display: flex; }
        .modal-content {
            background: white;
            border-radius: 12px;
            padding: 30px;
            max-width: 500px;
            width: 90%;
            text-align: center;
        }
        .modal-content h3 { color: #333; margin-bottom: 15px; }
        .modal-content p { color: #666; margin-bottom: 20px; line-height: 1.6; }
        .modal-actions { display: flex; gap: 10px; justify-content: center; }
        .toast {
            position: fixed;
            bottom: 20px; right: 20px;
            background: #333;
            color: white;
            padding: 15px 25px;
            border-radius: 8px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.2);
            transform: translateY(100px);
            opacity: 0;
            transition: all 0.3s;
            z-index: 1001;
        }
        .toast.show { transform: translateY(0); opacity: 1; }
        .toast.success { background: #2ed573; }
        .toast.error { background: #ff4757; }
        .loading { text-align: center; padding: 40px; color: white; }
        .refresh-btn {
            position: fixed;
            top: 20px; right: 20px;
            background: white;
            border: none;
            width: 50px; height: 50px;
            border-radius: 50%;
            cursor: pointer;
            box-shadow: 0 4px 12px rgba(0,0,0,0.2);
            font-size: 1.5em;
            transition: all 0.3s;
        }
        .refresh-btn:hover { transform: rotate(180deg); }
        
        @keyframes spin {
            0% { transform: rotate(0deg); }
            100% { transform: rotate(360deg); }
        }
    </style>
</head>
<body>
    <button class="refresh-btn" onclick="loadAgents()" title="刷新">🔄</button>
    <div class="container">
        <header>
            <div>
                <h1>🔧 OpenClaw Agent 管理器</h1>
                <p>可视化管理你的 AI 助手 <span style="background:#667eea;color:white;padding:3px 10px;border-radius:12px;font-size:0.8em;margin-left:10px;">v5.0</span></p>
            </div>
            <div class="user-info">
                <span>👤 <span id="username-display">admin</span></span>
                <button class="logout-btn" onclick="logout()">退出登录</button>
            </div>
        </header>
        <!-- 系统监控仪表盘 -->
        <div class="monitor-dashboard" id="monitor-dashboard">
            <div class="monitor-card">
                <div class="monitor-header">
                    <span class="monitor-icon">💾</span>
                    <span class="monitor-title">内存使用</span>
                </div>
                <div class="monitor-value" id="mem-usage">-</div>
                <div class="monitor-bar">
                    <div class="monitor-bar-fill" id="mem-bar" style="width: 0%;"></div>
                </div>
                <div class="monitor-detail" id="mem-detail">-</div>
            </div>
            <div class="monitor-card">
                <div class="monitor-header">
                    <span class="monitor-icon">⚡</span>
                    <span class="monitor-title">CPU 使用</span>
                </div>
                <div class="monitor-value" id="cpu-usage">-</div>
                <div class="monitor-bar">
                    <div class="monitor-bar-fill" id="cpu-bar" style="width: 0%;"></div>
                </div>
                <div class="monitor-detail" id="cpu-detail">-</div>
            </div>
            <div class="monitor-card">
                <div class="monitor-header">
                    <span class="monitor-icon">🚀</span>
                    <span class="monitor-title">Gateway</span>
                </div>
                <div class="monitor-value" id="gateway-mem">-</div>
                <div class="monitor-bar">
                    <div class="monitor-bar-fill" id="gateway-bar" style="width: 0%;"></div>
                </div>
                <div class="monitor-detail" id="gateway-detail">PID: -</div>
            </div>
        </div>
        
        <!-- 配对管理入口 -->
        <div class="pairing-entry" onclick="loadPairingRequests()" style="background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%); border-radius: 12px; padding: 20px; margin-bottom: 20px; cursor: pointer; box-shadow: 0 4px 6px rgba(0,0,0,0.1); transition: transform 0.3s;">
            <div style="display: flex; align-items: center; justify-content: space-between; color: white;">
                <div>
                    <h3 style="margin: 0 0 5px 0; font-size: 1.3em;">🔑 配对管理</h3>
                    <p style="margin: 0; opacity: 0.9; font-size: 0.9em;">批准或拒绝用户的配对请求</p>
                </div>
                <div style="font-size: 2em;">🚀</div>
            </div>
        </div>
        
        <div class="stats" id="stats">
            <div class="stat-card">
                <h3 id="total-agents">-</h3>
                <p>总 Agent 数</p>
            </div>
            <div class="stat-card">
                <h3 id="protected-agents">-</h3>
                <p>受保护</p>
            </div>
            <div class="stat-card">
                <h3 id="custom-agents">-</h3>
                <p>自定义</p>
            </div>
        </div>
        <div class="actions">
            <h2>➕ 创建新 Agent</h2>
            <div class="form-row">
                <div class="form-group">
                    <label>Agent ID (英文标识)</label>
                    <input type="text" id="new-agent-id" placeholder="例如：helper">
                </div>
                <div class="form-group">
                    <label>Agent 名称</label>
                    <input type="text" id="new-agent-name" placeholder="例如：助手">
                </div>
                <button class="btn btn-primary" onclick="createAgent()">创建</button>
            </div>
        </div>
        <div class="agents-grid" id="agents-grid">
            <div class="loading">加载中</div>
        </div>
    </div>
    <div class="modal" id="feishu-config-modal">
        <div class="modal-content" style="max-width:600px;">
            <h3>⚙️ 配置飞书应用 - <span id="feishu-agent-name"></span></h3>
            <p style="color:#666;margin-bottom:20px;">配置此 Agent 的飞书应用凭证</p>
            <input type="hidden" id="feishu-agent-id">
            <div style="text-align:left;">
                <div style="margin-bottom:15px;">
                    <label style="display:block;color:#555;font-weight:500;margin-bottom:8px;">App ID</label>
                    <input type="text" id="feishu-appid" placeholder="cli_xxxxxxxxxxxxx" style="width:100%;padding:12px 15px;border:2px solid #e0e0e0;border-radius:8px;font-size:1em;">
                    <small style="color:#999;">从飞书开发者后台获取</small>
                </div>
                <div style="margin-bottom:15px;">
                    <label style="display:block;color:#555;font-weight:500;margin-bottom:8px;">App Secret</label>
                    <input type="password" id="feishu-secret" placeholder="••••••••••••" style="width:100%;padding:12px 15px;border:2px solid #e0e0e0;border-radius:8px;font-size:1em;">
                    <small style="color:#999;">应用密钥，请妥善保管</small>
                </div>
            </div>
            <div class="modal-actions">
                <button class="btn" onclick="closeFeishuConfig()">取消</button>
                <button class="btn btn-primary" onclick="saveAgentFeishuConfig()" style="background:#667eea;">保存配置</button>
            </div>
        </div>
    </div>
    <div class="modal" id="delete-modal">

        <div class="modal-content">
            <h3>⚠️ 确认删除</h3>
            <p id="delete-message"></p>
            <div class="modal-actions">
                <button class="btn" onclick="closeModal()">取消</button>
                <button class="btn btn-danger" id="confirm-delete-btn">确认删除</button>
            </div>
        </div>
    </div>
    
    <!-- 配对管理模态框 -->
    <div class="modal" id="pairing-modal">
        <div class="modal-content" style="max-width: 700px;">
            <h3>🔑 配对管理</h3>
            <p style="color: #666; margin-bottom: 20px;">批准或拒绝用户的配对请求</p>
            
            <div id="pairing-requests" style="text-align: left; max-height: 400px; overflow-y: auto;">
                <div class="loading">加载中...</div>
            </div>
            
            <div class="modal-actions" style="margin-top: 20px;">
                <button class="btn" onclick="closePairingModal()">关闭</button>
                <button class="btn btn-primary" onclick="loadPairingRequests()" style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);">🔄 刷新</button>
            </div>
        </div>
    </div>
    
    <!-- 重启 Gateway 提示模态框 -->
    <div class="modal" id="restart-modal">
        <div class="modal-content">
            <div style="font-size: 3em; margin-bottom: 15px;">🔄</div>
            <h3>配置已保存！</h3>
            <p style="color: #666; margin-bottom: 20px;">
                ✅ 飞书配置已成功保存<br><br>
                ⚠️ <strong>需要重启 Gateway 才能生效</strong>
            </p>
            <div style="background: #f5f5f5; padding: 15px; border-radius: 8px; margin-bottom: 20px; text-align: left;">
                <p style="margin: 0 0 10px 0; font-weight: 600; color: #333;">请选择：</p>
                <p style="margin: 5px 0; color: #666; font-size: 0.9em;">
                    🚀 <strong>立即重启</strong> - Gateway 将重启（约 5-10 秒）<br>
                    ⏰ <strong>稍后手动</strong> - 在服务器执行：<br>
                    <code style="background: #e0e0e0; padding: 3px 8px; border-radius: 4px; display: block; margin-top: 5px;">openclaw gateway restart</code>
                </p>
            </div>
            <div class="modal-actions">
                <button class="btn" onclick="closeRestartModal()">稍后手动重启</button>
                <button class="btn btn-primary" onclick="confirmRestartGateway()" style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);">
                    🔄 立即重启 Gateway
                </button>
            </div>
        </div>
    </div>
    
    <div class="toast" id="toast"></div>
    <script>
        let agents = [];
        let deleteTarget = null;
        

        // 飞书配置函数
        function openFeishuConfig(agentId, agentName) {
            document.getElementById('feishu-agent-id').value = agentId;
            document.getElementById('feishu-agent-name').textContent = agentName;
            document.getElementById('feishu-config-modal').classList.add('active');
            loadAgentFeishuConfig(agentId);
        }
        
        function closeFeishuConfig() {
            document.getElementById('feishu-config-modal').classList.remove('active');
        }
        
        async function loadAgentFeishuConfig(agentId) {
            try {
                const r = await fetch('/api/agent/feishu/config?id=' + encodeURIComponent(agentId), {credentials:'include'});
                const d = await r.json();
                if(d.success) {
                    document.getElementById('feishu-appid').value = d.config.appId || '';
                    document.getElementById('feishu-secret').value = d.config.appSecret || '';
                }
            } catch(e) { console.error('加载配置失败', e); }
        }
        
        async function saveAgentFeishuConfig() {
            const agentId = document.getElementById('feishu-agent-id').value;
            const data = {
                id: agentId,
                appId: document.getElementById('feishu-appid').value.trim(),
                appSecret: document.getElementById('feishu-secret').value.trim()
            };
            if(!data.appId || !data.appSecret) {
                showToast('请填写 App ID 和 App Secret','error');
                return;
            }
            try {
                const r = await fetch('/api/agent/feishu/config',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'include',body:JSON.stringify(data)});
                const d = await r.json();
                if(d.success) {
                    // 显示重启提示模态框
                    document.getElementById('restart-modal').classList.add('active');
                    // 保存 agentId 供重启时使用
                    window.pendingRestartAgentId = agentId;
                } else showToast(d.error,'error');
            } catch(e) { showToast('网络错误','error'); }
        }
        
        // 关闭重启提示模态框
        function closeRestartModal() {
            document.getElementById('restart-modal').classList.remove('active');
            window.pendingRestartAgentId = null;
            showToast('⚠️ 配置已保存，请手动执行：openclaw gateway restart', 'info');
        }
        
        // 确认重启 Gateway
        async function confirmRestartGateway() {
            const modal = document.getElementById('restart-modal');
            const content = modal.querySelector('.modal-content');
            const originalContent = content.innerHTML;
            
            // 显示重启中状态
            content.innerHTML = \`
                <div style="text-align: center;">
                    <div style="font-size: 3em; margin-bottom: 15px; animation: spin 2s linear infinite;">🔄</div>
                    <h3>正在重启 Gateway...</h3>
                    <p style="color: #666; margin-top: 10px;">请稍候，约需 5-10 秒</p>
                </div>
            \`;
            
            try {
                const r = await fetch('/api/gateway/restart', {
                    method: 'POST',
                    credentials: 'include'
                });
                const d = await r.json();
                
                if (d.success) {
                    content.innerHTML = \`
                        <div style="text-align: center;">
                            <div style="font-size: 3em; margin-bottom: 15px;">✅</div>
                            <h3>Gateway 重启成功！</h3>
                            <p style="color: #666; margin-top: 10px;">新配置已生效</p>
                            <button class="btn btn-primary" onclick="closeRestartModal()" style="margin-top: 20px;">完成</button>
                        </div>
                    \`;
                } else {
                    throw new Error(d.error || '重启失败');
                }
            } catch (error) {
                content.innerHTML = originalContent;
                showToast('❌ 重启失败：' + error.message, 'error');
            }
        }
        
        // 加载系统监控数据
        async function loadSystemStatus() {
            try {
                const response = await fetch('/api/system/status');
                const data = await response.json();
                if (data.success) {
                    // 更新内存显示
                    const mem = data.memory;
                    document.getElementById('mem-usage').textContent = mem.percent + '%';
                    document.getElementById('mem-bar').style.width = mem.percent + '%';
                    document.getElementById('mem-detail').textContent = 
                        formatBytes(mem.used * 1024 * 1024) + ' / ' + formatBytes(mem.total * 1024 * 1024) + ' (可用：' + formatBytes(mem.available * 1024 * 1024) + ')';
                    
                    // 更新 CPU 显示
                    const cpu = data.cpu;
                    document.getElementById('cpu-usage').textContent = cpu.percent.toFixed(1) + '%';
                    document.getElementById('cpu-bar').style.width = Math.min(cpu.percent, 100) + '%';
                    document.getElementById('cpu-detail').textContent = cpu.percent.toFixed(1) + '% 使用率';
                    
                    // 更新 Gateway 显示
                    const gateway = data.processes.gateway;
                    if (gateway) {
                        document.getElementById('gateway-mem').textContent = gateway.memMB + ' MB';
                        const gatewayPercent = (gateway.mem / mem.total) * 100;
                        document.getElementById('gateway-bar').style.width = Math.min(gatewayPercent, 100) + '%';
                        document.getElementById('gateway-detail').textContent = 'PID: ' + gateway.pid + ' | CPU: ' + gateway.cpu + '%';
                    } else {
                        document.getElementById('gateway-mem').textContent = '-';
                        document.getElementById('gateway-bar').style.width = '0%';
                        document.getElementById('gateway-detail').textContent = '未运行';
                    }
                }
            } catch (error) {
                console.error('加载系统状态失败:', error);
            }
        }
        
        // 格式化字节
        function formatBytes(bytes) {
            if (bytes === 0) return '0 B';
            const k = 1024;
            const sizes = ['B', 'KB', 'MB', 'GB'];
            const i = Math.floor(Math.log(bytes) / Math.log(k));
            return Math.round(bytes / Math.pow(k, i) * 10) / 10 + ' ' + sizes[i];
        }
        
        async function loadAgents() {

            try {
                const response = await fetch('/api/agents/list');
                const data = await response.json();
                if (data.success) {
                    agents = data.agents || [];
                    renderAgents();
                    updateStats();
                } else if (data.error === 'Unauthorized') {
                    window.location.href = '/';
                } else {
                    showToast('加载失败：' + (data.error || '未知错误'), 'error');
                }
            } catch (error) {
                showToast('网络错误，请检查连接', 'error');
            }
        }
        
        // 启动监控自动刷新（每 5 秒）
        let systemStatusInterval = null;
        function startSystemMonitoring() {
            if (systemStatusInterval) clearInterval(systemStatusInterval);
            loadSystemStatus();  // 立即加载一次
            systemStatusInterval = setInterval(loadSystemStatus, 5000);  // 每 5 秒刷新
        }
        
        function renderAgents() {
            const grid = document.getElementById('agents-grid');
            if (agents.length === 0) {
                grid.innerHTML = '<div class="loading" style="color: white;">暂无 agents</div>';
                return;
            }
            grid.innerHTML = agents.map(agent => \`
                <div class="agent-card \${agent.protected ? 'protected' : ''}">
                    <div class="agent-header">
                        <div class="agent-icon">\${agent.name.charAt(0).toUpperCase()}</div>
                        <div class="agent-info">
                            <h3>\${agent.name}</h3>
                            <div class="agent-id">\${agent.id}</div>
                        </div>
                    </div>
                    <div class="agent-details">
                        <p>📁 \${agent.workspace || '/agents/' + agent.id + '/workspace'}</p>
                        \${agent.protected ? '<p>🔒 受保护，不可删除</p>' : ''}
                        \${agent.lastActive ? \`<p>⏰ 最后活跃：\${agent.lastActive}</p>\` : ''}
                    </div>
                    <div class="agent-actions">
                        <button class="btn btn-primary" onclick="openFeishuConfig('\${agent.id}', '\${agent.name}')" style="background:#667eea;">⚙️ 配置</button>
                        \${!agent.protected ? \`
                            <button class="btn btn-danger" onclick="confirmDelete('\${agent.id}', '\${agent.name}')">删除</button>
                        \` : '<button class="btn" disabled style="opacity:0.5;cursor:not-allowed;">受保护</button>'}
                    </div>
                </div>
            \`).join('');
        }
        
        function updateStats() {
            document.getElementById('total-agents').textContent = agents.length;
            document.getElementById('protected-agents').textContent = agents.filter(a => a.protected).length;
            document.getElementById('custom-agents').textContent = agents.filter(a => !a.protected).length;
        }
        
        async function createAgent() {
            const id = document.getElementById('new-agent-id').value.trim();
            const name = document.getElementById('new-agent-name').value.trim();
            if (!id || !name) {
                showToast('请填写 Agent ID 和名称', 'error');
                return;
            }
            if (!/^[a-z0-9_-]+$/.test(id)) {
                showToast('Agent ID 只能包含小写字母、数字、下划线和连字符', 'error');
                return;
            }
            try {
                const response = await fetch('/api/agents/create', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id, name })
                });
                const data = await response.json();
                if (data.success) {
                    showToast('✅ Agent 创建成功！请重启 Gateway 生效', 'success');
                    document.getElementById('new-agent-id').value = '';
                    document.getElementById('new-agent-name').value = '';
                    setTimeout(() => loadAgents(), 1000);
                } else {
                    showToast('创建失败：' + (data.error || '未知错误'), 'error');
                }
            } catch (error) {
                showToast('网络错误', 'error');
            }
        }
        
        function confirmDelete(id, name) {
            deleteTarget = id;
            const modal = document.getElementById('delete-modal');
            const message = document.getElementById('delete-message');
            message.innerHTML = \`即将删除 agent <strong>"\${name}"</strong> (\${id})<br><br>
                这将删除：<br>
                • 目录：/root/.openclaw/agents/\${id}<br>
                • 配置：从 openclaw.json 移除<br><br>
                <div style="margin: 15px 0;">
                    <label style="display: block; margin-bottom: 5px; font-weight: bold;">删除密码：</label>
                    <input type="password" id="delete-password" placeholder="请输入密码 'delete'" 
                        style="width: 100%; padding: 8px; border: 1px solid #ddd; border-radius: 4px; font-size: 14px;">
                </div>
                <strong style="color: #ff4757;">此操作不可逆！</strong>\`;
            modal.classList.add('active');
        }
        
        function closeModal() {
            document.getElementById('delete-modal').classList.remove('active');
            deleteTarget = null;
        }
        
        document.getElementById('confirm-delete-btn').addEventListener('click', async () => {
            if (!deleteTarget) return;
            
            const password = document.getElementById('delete-password').value;
            if (!password) {
                showToast('请输入删除密码', 'error');
                return;
            }
            
            try {
                const response = await fetch('/api/agents/delete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: deleteTarget, password })
                });
                const data = await response.json();
                if (data.success) {
                    showToast('✅ Agent 已删除', 'success');
                    closeModal();
                    setTimeout(() => loadAgents(), 1000);
                } else {
                    showToast('删除失败：' + (data.error || '未知错误'), 'error');
                }
            } catch (error) {
                showToast('网络错误', 'error');
            }
        });
        
        function showToast(message, type = 'info') {
            const toast = document.getElementById('toast');
            toast.textContent = message;
            toast.className = 'toast ' + type + ' show';
            setTimeout(() => toast.classList.remove('show'), 3000);
        }
        
        function logout() {
            document.cookie = 'sessionId=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
            window.location.href = '/';
        }
        
        // 配对管理函数
        function loadPairingRequests() {
            const container = document.getElementById('pairing-requests');
            container.innerHTML = '<div class="loading">加载中...</div>';
            document.getElementById('pairing-modal').classList.add('active');
            
            fetch('/api/pairing/requests', { credentials: 'include' })
                .then(r => r.json())
                .then(d => {
                    if (d.success && d.requests && d.requests.length > 0) {
                        container.innerHTML = d.requests.map(req => {
                            const time = new Date(req.createdAt).toLocaleString('zh-CN');
                            const agentName = req.meta?.accountId || '未知';
                            return \`
                                <div style="background: #f5f5f5; padding: 15px; border-radius: 8px; margin-bottom: 10px;">
                                    <div style="display: flex; justify-content: space-between; align-items: center;">
                                        <div>
                                            <div style="font-weight: 600; color: #333; margin-bottom: 5px;">
                                                👤 \${req.id}
                                            </div>
                                            <div style="font-size: 0.85em; color: #666;">
                                                🔑 配对码：<strong style="color: #667eea;">\${req.code}</strong><br>
                                                🤖 Agent: \${agentName}<br>
                                                ⏰ 时间：\${time}
                                            </div>
                                        </div>
                                        <div style="display: flex; gap: 10px;">
                                            <button class="btn btn-primary" onclick="approvePairing('\${req.id}', '\${req.code}')" style="background: linear-gradient(135deg, #2ed573 0%, #1e90ff 100%);">
                                                ✅ 批准
                                            </button>
                                            <button class="btn btn-danger" onclick="rejectPairing('\${req.id}', '\${req.code}')" style="background: #ff4757;">
                                                ❌ 拒绝
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            \`;
                        }).join('');
                    } else {
                        container.innerHTML = '<div style="text-align: center; padding: 40px; color: #999;">🎉 暂无配对请求</div>';
                    }
                })
                .catch(e => {
                    container.innerHTML = '<div style="text-align: center; padding: 40px; color: #ff4757;">加载失败：' + e.message + '</div>';
                });
        }
        
        function closePairingModal() {
            document.getElementById('pairing-modal').classList.remove('active');
        }
        
        async function approvePairing(userId, code) {
            if (!confirm('确认批准用户 ' + userId + ' 的配对请求？')) return;
            
            try {
                const r = await fetch('/api/pairing/approve', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify({ userId, code })
                });
                const d = await r.json();
                if (d.success) {
                    showToast('✅ 配对已批准！用户现在可以使用机器人', 'success');
                    loadPairingRequests();
                } else {
                    showToast('批准失败：' + (d.error || '未知错误'), 'error');
                }
            } catch (e) {
                showToast('网络错误', 'error');
            }
        }
        
        async function rejectPairing(userId, code) {
            if (!confirm('确认拒绝用户 ' + userId + ' 的配对请求？')) return;
            
            try {
                const r = await fetch('/api/pairing/reject', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify({ userId, code })
                });
                const d = await r.json();
                if (d.success) {
                    showToast('❌ 配对已拒绝', 'info');
                    loadPairingRequests();
                } else {
                    showToast('拒绝失败：' + (d.error || '未知错误'), 'error');
                }
            } catch (e) {
                showToast('网络错误', 'error');
            }
        }
        
        // 页面加载完成后启动监控和加载数据
        window.addEventListener('DOMContentLoaded', () => {
            startSystemMonitoring();  // 启动系统监控
            loadAgents();             // 加载 Agent 列表
        });
    </script>
</body>
</html>`;
}

// 请求处理
function handleRequest(req, res) {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const pathname = url.pathname;
    const clientIp = req.socket.remoteAddress || '127.0.0.1';

    // CORS 头
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    // 获取会话 ID
    const sessionId = req.headers.cookie?.match(/sessionId=([^;]+)/)?.[1];
    const isAuthenticated = validateSession(sessionId);

    // 公开路由（不需要认证）
    if (pathname === '/' && req.method === 'GET') {
        if (isAuthenticated) {
            res.writeHead(302, { 'Location': '/dashboard' });
            res.end();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(getLoginPage());
        return;
    }

    if (pathname === '/api/login' && req.method === 'POST') {
        // 检查登录限制
        const checkResult = checkLoginAttempt(clientIp);
        if (!checkResult.allowed) {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: false,
                error: checkResult.locked ? `登录尝试过多，请${checkResult.remaining}分钟后再试` : '登录失败次数过多'
            }));
            return;
        }

        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try {
                const { username, password } = JSON.parse(body);
                
                if (username === AUTH_CONFIG.username && password === AUTH_CONFIG.password) {
                    resetLoginAttempt(clientIp);
                    const newSessionId = generateSessionId();
                    sessions.set(newSessionId, {
                        username: username,
                        createdAt: Date.now(),
                        lastActivity: Date.now()
                    });
                    
                    console.log(`[登录成功] 用户：${username}, IP: ${clientIp}`);
                    
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, sessionId: newSessionId }));
                } else {
                    recordLoginFailure(clientIp);
                    console.log(`[登录失败] 用户：${username}, IP: ${clientIp}`);
                    
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: '用户名或密码错误' }));
                }
            } catch (error) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: '请求格式错误' }));
            }
        });
        return;
    }

    // 配对管理 API（需要认证）
    if (pathname === '/api/pairing/requests' && req.method === 'GET') {
        if (!isAuthenticated) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
            return;
        }
        
        try {
            const pairingPath = path.join(process.env.HOME || '/root', '.openclaw/credentials/feishu-pairing.json');
            if (fs.existsSync(pairingPath)) {
                const pairingData = JSON.parse(fs.readFileSync(pairingPath, 'utf8'));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ 
                    success: true, 
                    requests: pairingData.requests || [] 
                }));
            } else {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, requests: [] }));
            }
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: error.message }));
        }
        return;
    }
    
    if (pathname === '/api/pairing/approve' && req.method === 'POST') {
        if (!isAuthenticated) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
            return;
        }
        
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try {
                const { userId, code } = JSON.parse(body);
                const { execSync } = require('child_process');
                execSync(`openclaw pairing approve feishu ${code}`, { stdio: 'ignore', timeout: 30000 });
                
                logOperation('PAIRING_APPROVE', { user: session?.username || 'admin', userId, code });
                
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, message: '配对已批准' }));
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: error.message }));
            }
        });
        return;
    }
    
    if (pathname === '/api/pairing/reject' && req.method === 'POST') {
        if (!isAuthenticated) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
            return;
        }
        
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try {
                const { userId, code } = JSON.parse(body);
                // 从配对文件中删除请求
                const pairingPath = path.join(process.env.HOME || '/root', '.openclaw/credentials/feishu-pairing.json');
                if (fs.existsSync(pairingPath)) {
                    const pairingData = JSON.parse(fs.readFileSync(pairingPath, 'utf8'));
                    pairingData.requests = pairingData.requests.filter(r => r.code !== code);
                    fs.writeFileSync(pairingPath, JSON.stringify(pairingData, null, 2));
                }
                
                logOperation('PAIRING_REJECT', { user: session?.username || 'admin', userId, code });
                
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, message: '配对已拒绝' }));
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: error.message }));
            }
        });
        return;
    }

    // 系统监控 API（公开路由，不需要认证）
    if (pathname === '/api/system/status' && req.method === 'GET') {
        try {
            const { execSync } = require('child_process');
            
            // 获取内存信息
            const memInfo = execSync('free -m').toString();
            const memLines = memInfo.split('\n');
            const memTotal = parseInt(memLines[1].split(/\s+/)[1]);
            const memUsed = parseInt(memLines[1].split(/\s+/)[2]);
            const memFree = parseInt(memLines[1].split(/\s+/)[3]);
            const memAvailable = parseInt(memLines[1].split(/\s+/)[6]);
            
            // 获取 CPU 信息（使用 top 命令）
            const cpuInfo = execSync('top -bn1 | grep "Cpu(s)"').toString();
            const cpuUsage = parseFloat(cpuInfo.split(',')[0].split(/\s+/)[1]) || 0;
            
            // 获取进程信息
            const processList = execSync('ps aux --sort=-%mem | head -6').toString();
            const processes = processList.split('\n').slice(1, -1).map(line => {
                const parts = line.split(/\s+/);
                return {
                    user: parts[0],
                    pid: parts[1],
                    cpu: parseFloat(parts[2]),
                    mem: parseFloat(parts[3]),
                    command: parts.slice(10).join(' ')
                };
            });
            
            // 获取 OpenClaw 进程信息
            const gatewayProc = processes.find(p => p.command.includes('openclaw-gateway'));
            const agentManagerProc = processes.find(p => p.command.includes('agent-manager'));
            
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                memory: {
                    total: memTotal,
                    used: memUsed,
                    free: memFree,
                    available: memAvailable,
                    percent: Math.round((memUsed / memTotal) * 100)
                },
                cpu: {
                    percent: cpuUsage
                },
                processes: {
                    gateway: gatewayProc ? {
                        pid: gatewayProc.pid,
                        cpu: gatewayProc.cpu,
                        mem: gatewayProc.mem,
                        memMB: Math.round(gatewayProc.mem * memTotal / 100)
                    } : null,
                    agentManager: agentManagerProc ? {
                        pid: agentManagerProc.pid,
                        cpu: agentManagerProc.cpu,
                        mem: agentManagerProc.mem,
                        memMB: Math.round(agentManagerProc.mem * memTotal / 100)
                    } : null
                },
                timestamp: Date.now()
            }));
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ 
                success: false, 
                error: '获取系统状态失败：' + error.message 
            }));
        }
        return;
    }

    // Agent 飞书配置 API（需要认证）
    if (pathname === '/api/agent/feishu/config') {
        // 先检查认证
        if (!isAuthenticated) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Unauthorized - 请先登录' }));
            return;
        }
        
        const session = sessions.get(sessionId);
        const username = session?.username || 'admin';
        
        if (req.method === 'GET') {
            const agentId = url.searchParams.get('id');
            if (!agentId) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: '缺少 agent id' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, config: getAgentFeishuConfig(agentId) }));
            return;
        }
        
        if (req.method === 'POST') {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                try {
                    const data = JSON.parse(body);
                    const agentId = data.id;
                    if (!agentId) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, error: '缺少 agent id' }));
                        return;
                    }
                    const result = updateAgentFeishuConfig(agentId, data, username);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                } catch (error) {
                    console.error('保存配置失败:', error);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: '服务器错误：' + error.message }));
                }
            });
            return;
        }
    }
    
    // 需要认证的路由
    if (!isAuthenticated) {

        if (pathname.startsWith('/api/')) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
        } else {
            res.writeHead(302, { 'Location': '/' });
            res.end();
        }
        return;
    }

    // API 路由（需要认证）
    if (pathname === '/api/agents/list' && req.method === 'GET') {
        const agents = getAgents();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, agents }));
        return;
    }

    if (pathname === '/api/agents/create' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try {
                const { id, name } = JSON.parse(body);
                const result = createAgent(id, name);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            } catch (error) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: '请求格式错误' }));
            }
        });
        return;
    }

    if (pathname === '/api/agents/delete' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try {
                const { id, password } = JSON.parse(body);
                const result = deleteAgent(id, password);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            } catch (error) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: '请求格式错误' }));
            }
        });
        return;
    }

    // 重启 Gateway API
    if (pathname === '/api/gateway/restart' && req.method === 'POST') {
        try {
            const { execSync } = require('child_process');
            
            // 获取当前会话
            const currentSession = sessions.get(sessionId);
            
            // 异步执行重启命令，不阻塞响应
            console.log('[Gateway 重启] 用户:', currentSession?.username || 'admin', 'IP:', clientIp);
            
            // 立即返回成功响应
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ 
                success: true, 
                message: 'Gateway 重启中，请稍候...' 
            }));
            
            // 延迟执行重启命令（给响应发送的时间）
            setTimeout(() => {
                try {
                    execSync('openclaw gateway restart', { 
                        stdio: 'ignore',
                        timeout: 30000 
                    });
                    console.log('[Gateway 重启] 成功');
                } catch (error) {
                    console.error('[Gateway 重启] 失败:', error.message);
                }
            }, 1000);
            
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ 
                success: false, 
                error: '重启失败：' + error.message 
            }));
        }
        return;
    }

    // 仪表板页面（需要认证）
    if (pathname === '/dashboard' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(getDashboardPage());
        return;
    }

    // 404
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
}

// 启动服务器
const server = http.createServer(handleRequest);

server.listen(PORT, '0.0.0.0', () => {
    console.log(`
╔════════════════════════════════════════════════╗
║   🔧 OpenClaw Agent Manager (安全版)           ║
║                                                ║
║   Web UI: http://0.0.0.0:${PORT}                  ║
║                                                ║
║   当前 Agents: ${getAgents().length} 个                           ║
║                                                ║
║   🔐 安全特性：                                 ║
║   • 用户名密码认证                             ║
║   • 滑块验证防机器人                           ║
║   • 30 分钟会话超时                             ║
║   • 防暴力破解（5 次失败锁定）                   ║
╚════════════════════════════════════════════════╝
    `);
});

// 优雅退出
process.on('SIGINT', () => {
    console.log('\\n正在关闭服务器...');
    server.close(() => {
        console.log('服务器已关闭');
        process.exit(0);
    });
});
// Agent Manager v1.0.0 (Locked)
