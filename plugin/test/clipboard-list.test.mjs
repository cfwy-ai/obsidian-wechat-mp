import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio/slim';
import { materializeNestedLists } from '../src/nested-lists.mjs';

test('仅复制时将普通列表改为可粘贴的实际编号，保留序号和图组相邻关系', () => {
 const gallery = '<section data-wechat-gallery-row="a"><img src="a"><img src="b"></section>';
 const source = '<section id="nice"><ol start="2"><li>A</li><li value="9"><b>B</b></li><li>C</li></ol>'+gallery+'</section>';
 assert.equal(materializeNestedLists(source).html,source);
 const result = materializeNestedLists(source,{explicitOrderedLists:true});
 assert.equal(result.warnings.length,0);
 const $ = load(result.html,null,false);
 assert.deepEqual($('[data-wechat-list-marker]').toArray().map(i=>$(i).text().trim()),['2.','9.','10.']);
 assert.equal($('ol').length,0); assert.equal($('b').text(),'B');assert(result.html.includes(gallery));
 assert.equal(materializeNestedLists(result.html,{explicitOrderedLists:true}).html,result.html);
});
test('保留普通无序列表、代码、主题手绘序号和任务标记',()=>{
 const raw = '<section id="nice"><ul><li>项目</li></ul><pre><code>&lt;ol&gt;</code></pre><img data-wechat-generated-heading="true" src="t"><ol><li class="wechat-task-item">a</li></ol></section>';
 const $=load(materializeNestedLists(raw,{explicitOrderedLists:true}).html,null,false);
 assert.equal($('ul > li').text(),'项目');assert.equal($('pre').text(),'<ol>');assert.equal($('img').length,1);
 assert.equal($('[data-wechat-list-marker]').length,0);
});
