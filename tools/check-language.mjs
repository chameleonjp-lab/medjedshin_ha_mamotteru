import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
const source=readFileSync(new URL('../localization.js',import.meta.url),'utf8');
function language(preferred,saved){
 const spoof={window:{},navigator:{languages:preferred,language:preferred[0]},localStorage:{getItem:()=>saved}};
 runInNewContext(source.replace('window.MedjedLanguage = { init,','window.MedjedLanguage = { selected: language, init,'),spoof);
 return spoof.window.MedjedLanguage.selected;
}
test('browser initial language preserves supported script, locale aliases and saved selection',()=>{
 for(const [input,want,next] of [["zh_HK","zh-Hant"],["pt_BR","pt-BR"],["zh-Hans-TW","zh-Hans"],["zh-x-hant","zh-Hans"],["zh--HK","fr","fr-CA"],["xx","ja"]])assert.equal(language(next?[input,next]:[input]),want);
 assert.equal(language(['zh-HK'],'de'),'de');
});
