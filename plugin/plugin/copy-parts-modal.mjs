import { Modal, Notice } from 'obsidian';

// Each button owns a fully prepared fragment. Nothing is written until clicked.
export class CopyPartsModal extends Modal {
  constructor(app, parts, write, onDismiss) {
    super(app);
    this.parts = parts;
    this.write = write;
    this.onDismiss = onDismiss;
  }

  onOpen() {
    this.modalEl.addClass('wechat-mp-copy-parts');
    this.titleEl.setText('分段复制图文');
    const root = this.contentEl;
    const visited = new Set();
    const count = this.parts.length;
    root.createEl('p', { text: '从第一段开始，复制后粘贴到公众号正文末尾。等图片显示完整，再复制下一段。' });
    const status = root.createEl('p', { cls: 'wechat-mp-copy-status', attr: {'aria-live':'polite'} });
    const entries = this.parts.map((part,i) => {
      const row = root.createDiv('wechat-mp-copy-part');
      const info = row.createDiv();
      const n = part.stats.articleImages.total, h = part.stats.headingImages.total;
      info.createEl('strong', { text: '第 ' + (i+1) + ' 段' });
      info.createEl('small', { text: ['正文图 '+n+' 张', h ? '标题图 '+h+' 张' : '',(part.stats.limits.htmlBytes/1048576).toFixed(2)+' MiB'].filter(Boolean).join(' · ') });
      const button = row.createEl('button', { text:'复制', attr:{'aria-label':'复制第 '+(i+1)+' 段'} });
      button.onclick = async () => {
        if (this.pending || this.closed) return;
        this.pending = true;
        button.disabled = true;
        try {
          await this.write(part);
          visited.add(i);
          button.setText('重新复制');
          update();
          status.setText('已复制第 '+(i+1)+' 段，共 '+count+' 段。请粘贴后检查图片。');
        } catch (err) {
          new Notice(err.message || '复制失败，请重新打开分段复制。', 7500);
          this.close();
        } finally {
          button.disabled = false;
          this.pending = false;
        }
      };
      return button;
    });
    function update() {
      const next = entries.findIndex((_,i)=>!visited.has(i));
      entries.forEach((b,i)=>b.classList.toggle('mod-cta',i===next));
    }
    update();
    status.setText('共 '+count+' 段，当前尚未写入剪贴板。');
    const actions = root.createDiv('modal-button-container');
    actions.createEl('button',{text:'关闭'}).onclick=()=>this.close();
  }

  onClose() {
    this.closed = true;
    this.contentEl.empty();
    this.onDismiss?.();
  }
}
