# Starforge 即梦上传桥

即梦生成页优先使用 `showOpenFilePicker()`。该原生窗口不会向当前 Codex 浏览器控制层暴露标准 `filechooser` 事件，导致参考素材无法自动批量上传。

本扩展仅在 `https://jimeng.jianying.com/ai-tool/generate*` 生效，将该接口降级为网页原本自带的标准 `<input type="file">` 回退路径。它不读取页面内容、不访问网络，也不自行上传文件；真正的文件选择仍由 Codex 的受控文件上传接口完成。

## 一次性安装

1. 在 Chrome 打开 `chrome://extensions`。
2. 打开右上角“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择本目录：`C:\Users\赵元章\Documents\ChatGPT\starforge-kernel\tools\jimeng-upload-bridge`。
5. 刷新已经打开的即梦生成页。

页面加载后，扩展会在根节点写入 `data-starforge-jimeng-upload-bridge="input-file-v1"`。自动化必须先验证该标记，再点击参考内容上传控件；标记缺失时禁止上传、禁止回退剪贴板。
