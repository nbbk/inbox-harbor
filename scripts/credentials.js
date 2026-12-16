'use strict';
// Reports credential configuration status WITHOUT printing secrets.
// The admin token is only shown with an explicit --reveal flag, for the
// operator standing at their own terminal; default output is safe to paste
// into logs or support requests.
const fs = require('fs');
const path = require('path');
const { tokenPath } = require('../instance-config');

const reveal = process.argv.includes('--reveal');
const file = tokenPath(process.env.DATA_DIR || path.join(__dirname, '..'));
if (process.env.INBOXHARBOR_ADMIN_TOKEN) {
  console.log(reveal
    ? `管理口令（来自环境变量）：${process.env.INBOXHARBOR_ADMIN_TOKEN}`
    : '管理口令：已通过环境变量 INBOXHARBOR_ADMIN_TOKEN 配置（不显示；需要查看时加 --reveal）');
} else if (fs.existsSync(file)) {
  console.log(reveal
    ? `管理口令：${fs.readFileSync(file, 'utf8').trim()}`
    : `管理口令：已生成并保存在 ${file}（不显示；需要查看时加 --reveal）`);
} else {
  console.log('尚未生成管理口令。请先运行 npm start。');
}
console.log(`Microsoft OAuth：${process.env.MICROSOFT_CLIENT_ID ? '已通过环境变量配置' : '未配置（可启动，授权前再设置）'}`);
console.log(`Google OAuth：${process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? '已通过环境变量配置' : '未配置（可启动，授权前再设置）'}`);
console.log(`主密钥：${process.env.INBOXHARBOR_MASTER_KEY ? '已通过环境变量 INBOXHARBOR_MASTER_KEY 配置（不显示）' : '使用数据目录密钥文件 inboxharbor.key（请单独异地保管）'}`);
