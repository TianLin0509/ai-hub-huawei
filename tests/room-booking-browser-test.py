"""Real browser + Python read_rooms integration, using only a local fixture.

Usage: python tests/room-booking-browser-test.py --node <node.exe> --browser <msedge.exe>
Profiles/results stay in artifacts/room-booking-browser-* for review.
"""
import argparse
from datetime import datetime
from types import SimpleNamespace
import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from unittest.mock import patch

parser = argparse.ArgumentParser()
parser.add_argument('--node', default='node')
parser.add_argument('--browser', required=True)
args = parser.parse_args()
ROOT = Path(__file__).resolve().parents[1]
bundle = ROOT / 'core/company-assistant/room-component'
out = ROOT / 'artifacts' / ('room-booking-browser-' + str(os.getpid()))
out.mkdir(parents=True, exist_ok=False)
sys.path.insert(0, str(bundle / 'msz-code-2.1.3.zip'))
from msz import config as C
spec = importlib.util.spec_from_file_location('msz.engine', bundle / 'engine.py')
engine = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = engine
spec.loader.exec_module(engine)

bridge = subprocess.Popen([args.node, str(ROOT/'tests/helpers/room-browser-bridge.js'), args.browser, str(out/'profile')],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8',
    creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)

class Page:
    def expression(self, expression):
        bridge.stdin.write(json.dumps({'expression': expression})+'\n')
        bridge.stdin.flush()
        response = json.loads(bridge.stdout.readline())
        if 'error' in response:
            raise RuntimeError(response['error'])
        return response.get('value')

    def evaluate(self, script, arg=None):
        return self.expression('('+script+')('+json.dumps(arg)+')')

page = Page()
names = [f'测试楼-R{i:02d}' for i in range(23)]
results = []
try:
    assert json.loads(bridge.stdout.readline()) == {'ready': True}
    # Local replica of the 10/30/50 menu. A page change paints the
    # number before its rows. Only this offline document has a submit handler.
    def booking_case(mode, priorities, expected, moves, count=41, maximum=30, retry=False):
        page.expression("document.open(); document.write(" + json.dumps("""<!doctype html>
        <style>body{margin:0}.room{display:flex;height:24px}.room span{width:443px;flex:none}
        .slot{width:30px;height:24px;flex:none}#rooms{height:250px;width:1300px;overflow:auto}
        .ev_select,.ev_popup_option,[aria-label]{cursor:pointer;padding:4px;line-height:32px}</style>
        <input class="ev_datepicker_input" value="2026/12/29">
        <div class="ev_selectCom order-time-select">09:00</div>
        <div class="ev_selectCom order-time-select">01</div>
        <div class="ev_selectCom order-time-select">00</div>
        <section><div id="rooms"></div><div class="ev_paging">
        <span class="ev_paging_count"></span><span class="ev_input ev_select"></span>
        <span aria-label="上一页"><span class="ev_paging_left_arrow">‹</span></span>
        <span class="ev_paging_page ev_paging_selected"></span>
        <span aria-label="下一页"><span class="ev_paging_right_arrow">›</span></span>
        </div></section><div class="ev_popup_container"></div>
        <button onclick="confirmed++">确认</button>
        <button onclick="sent++;this.innerText='预订成功'">预定</button>""") + "); document.close()")
        page.evaluate("""([mode,total,max])=>{
          window.chosen=[];window.moves=[];window.sent=0;window.confirmed=0;window.menuClicks=0;
          const q=s=>document.querySelector(s), grid=q('#rooms'), size=q('.ev_select'),
            menu=q('.ev_popup_container'), badge=q('.ev_paging_selected');
          let n=1, limit=30;
          q('.ev_paging_count').textContent='总记录数: '+total;
          function draw(){
            size.textContent=limit+' 条/页';badge.textContent=n;grid.innerHTML='';
            grid.style.marginLeft=n===2?'17px':'0';
            for(let i=(n-1)*limit+1;i<=Math.min(n*limit,total);++i){
              const row=document.createElement('div');row.className='room';
              row.innerHTML='<span>R'+i+'</span>';grid.append(row);
              for(let j=0;j<26;++j){
                const c=document.createElement('div');
                c.className='slot'+(mode==='taken'&&i===41&&j===2?' order':'');
                c.onclick=()=>{chosen.push([i,j]);if(mode==='shift')row.firstChild.textContent='changed'};
                row.append(c);
              }
            }
          }
          for(const d of [-1,1])q(d===1?'[aria-label="下一页"]':'[aria-label="上一页"]').onclick=()=>{
            moves.push(d);if(mode==='stuck')return;
            n+=d;badge.textContent=n;setTimeout(draw,mode==='slow-turn'?9000:1050);
          };
          size.onclick=()=>{
            menuClicks++;
            if(menu.childElementCount){menu.innerHTML='';return}
            for(const v of [10,30,50,60,100].filter(x=>x<=max)){
              const e=document.createElement('span'); e.className='ev_popup_option';
              e.textContent=v+' 条/页';menu.append(e);
              e.onclick=()=>{
                moves.push(v);menu.innerHTML='';limit=v;n=1;
                if(mode==='slow-size')setTimeout(draw,9000);else draw();
              };
            }
          };
          draw();
          if(mode==='fixed')size.remove();
        }""", [mode, count, maximum])
        b = engine.Booker.__new__(engine.Booker)
        b.cfg, b.page, b.stop, b.factor = copy.deepcopy(C.DEFAULTS), page, threading.Event(), 1
        b.cfg.update({'优先会议室': priorities, '开始时间': '09:00', '时长小时': 1, '时长分钟': 0})
        b.cfg['高级'].update({'自动标定网格': True,'网格起点X':472,'格子宽度':30})
        b.grid_x0, b.cell_w, b.grid_start_h, b.calibrated = 472, 30, 8.5, False
        b.clock, b.warnings = datetime, []
        b.log = b.shot = b.sleep = b.fill_form = lambda *a: None
        b.open_page = lambda **kw: None
        b.open_room_dialog = lambda date: b.wait_room_list(date, timeout=2)
        t = time.monotonic()
        try:
            if mode == 'backup':
                main = object()
                b.page = main
                b.ctx = SimpleNamespace(new_page=lambda: page)
                page.set_default_timeout = b.watch_booking_api = lambda *a: None
                tab, result = b.arm_backup('2026/12/29', ['R1'], time.time()+20)
                assert tab is page and b.page is main and not page.expression('sent')
                b.page = tab
            else:
                result = b.prepare('2026/12/29', retry=retry)
        except RuntimeError as exc:
            assert expected is None and ('翻页' in str(exc) or '读取未完成' in str(exc) or '格子' in str(exc)), str(exc)
            assert page.expression('[confirmed,sent]') == [0,0]
        else:
            assert expected and result == 'R'+str(expected), (mode, result, b.room_checks)
            assert page.expression('chosen') == [[expected,2],[expected,3]], page.expression('chosen')
            assert b.submit(None, 1, 500, 'fixture')[0] == 'success'
            assert page.expression('[confirmed,sent]') == [1,1]
        if count <= 30:
            assert page.expression('menuClicks') == 0, (mode, page.expression('menuClicks'))
        assert page.expression('moves') == moves, (mode, page.expression('moves'))
        # A stuck page also spends time scrolling the first page before the timeout.
        assert time.monotonic()-t < (engine.ROOM_LIST_WAIT + 8 if mode == 'stuck' else 25)
        print('PASS: booking', mode, moves, round(time.monotonic()-t,2), flush=True)

    booking_case('single', ['R20'], 20, [], count=20, maximum=50)
    booking_case('slow-size', ['R41','R1'], 41, [50], maximum=50)
    booking_case('slow-turn', ['R41','R1'], 41, [1])
    booking_case('expand', ['R41','R1'], 41, [50], maximum=50)
    booking_case('larger', ['R59','R1'], 59, [60], count=59, maximum=100)
    booking_case('prefer', ['R41','R1'], 41, [1])
    booking_case('taken', ['R41','R1'], 1, [1,-1], count=60)
    booking_case('only-second', ['R61'], 61, [60,1], count=61, maximum=100, retry=True)
    booking_case('fixed', ['R41','R1'], 41, [1])
    booking_case('backup', ['R1','R41'], 41, [1])
    booking_case('shift', ['R1'], None, [], count=20)
    booking_case('stuck', ['R41','R1'], None, [1])
    cases = [('container', 280, 0), ('container', 140, 0),
             ('document', 0, 0), ('fits-document', 0, 0),
             ('ancestor-clipped', 280, 0), ('hidden-owner', 140, 0),
             ('container', 280, 1100)]
    for layout, height, delay in cases:
        rows = ''.join('<section class="row"><span data-name="'+name+'">'+name+'</span>'+('<div class="cell"></div>'*24)+'</section>' for name in names)
        content = '<style>body{margin:0}.row{display:flex;height:28px}.row span{display:block;width:240px;flex:none}.cell{width:30px;height:28px;flex:none;background:#eee}#rooms{margin-top:260px;width:980px;height:'+str(height)+'px;overflow:auto}</style><div id="rooms">'+rows+'</div>'
        if layout == 'document':
            content += '<style>#rooms{height:auto;margin-top:760px;overflow:visible}</style>'
        elif layout == 'fits-document':
            content += '<style>#rooms{height:auto;margin-top:0;overflow:visible}</style>'
        elif layout == 'ancestor-clipped':
            content = '<div style="height:400px;overflow:hidden">'+content+'</div>'
        elif layout == 'hidden-owner':
            content += '<style>#rooms{overflow:hidden}</style>'
        page.expression('document.open();document.write('+json.dumps('<!doctype html>'+content)+');document.close()')
        page.expression('delete window.__mszRoomScroll')
        if delay:
            page.expression('''(() => { const box=document.getElementById('rooms'); let timer;
              box.addEventListener('scroll', () => { clearTimeout(timer); box.setAttribute('aria-busy','true');
                for(const e of box.querySelectorAll('[data-name]')) e.textContent='';
                timer=setTimeout(() => {for(const e of box.querySelectorAll('[data-name]')) e.textContent=e.dataset.name;
                  box.removeAttribute('aria-busy');}, DELAY); }); })()'''.replace('DELAY', str(delay)))
        b = engine.Booker.__new__(engine.Booker)
        b.cfg, b.page, b.stop, b.factor = copy.deepcopy(C.DEFAULTS), page, threading.Event(), 1
        b.log = lambda *a: None
        b.launch = b.close = b.open_page = lambda: None
        b.fill_form = b.open_room_dialog = b.shot = lambda *a: None
        start = time.monotonic()
        expected_error = layout in ('ancestor-clipped', 'hidden-owner')
        try:
            with patch.object(engine, 'Booker', return_value=b):
                found = engine.read_rooms(b.cfg, b.log, b.stop, '2026/11/20')
        except RuntimeError as exc:
            assert expected_error and '读取未完成' in str(exc), str(exc)
            found = None
        else:
            assert not expected_error, 'clipped list must not return partial success'
            assert found == names, {'missing': list(set(names)-set(found)), 'found': found}
        result = {'layout': layout, 'height': height, 'paintDelayMs': delay,
                  'found': len(found) if found is not None else None,
                  'incompleteRejected': found is None, 'seconds': round(time.monotonic()-start, 2)}
        results.append(result)
        print(json.dumps(result), flush=True)
    page.expression('document.body.insertAdjacentHTML("beforeend", '+json.dumps(
        '<input class="ev_datepicker_input" value="2026/11/20"><button aria-selected="true">全部会议室</button>')+')')
    diagnostic = page.evaluate(engine.JS_ROOM_DIAGNOSTICS, names[-1])
    assert diagnostic['formDate'] == '2026/11/20' and diagnostic['activeRoomTab'] == '全部会议室', diagnostic
    assert diagnostic['leafMatches'] == 1 and diagnostic['visibleMatches'] >= 1, diagnostic
    assert page.evaluate(engine.JS_ROOM_DIAGNOSTICS, 'missing-fixture-room')['labelMatches'] == 0
    print('PASS: failure diagnostic fields from real browser DOM', flush=True)
    # Same list viewed as 20 rows on one page and then two pages of 10.
    # The last page can fit without a scroll bar. No selection or submit is allowed.
    markup = """<!doctype html><style>
    .room{display:flex;height:28px}.room span{width:240px}.slot{width:30px;height:28px}
    #rooms{height:280px;width:990px;overflow:auto}.ev_paging{margin-top:3px;line-height:24px}
    [aria-label]{padding:3px;cursor:pointer}</style>
    <aside><div class="ev_paging"><span aria-label="下一页" onclick="window.wrong++">›</span></div></aside>
    <section><div><div><div id="rooms"></div></div></div>
    <div class="ev_paging"><span class="ev_paging_count"></span><div>
    <span class="ev_select"></span><span class="ev_paging_page ev_paging_selected">1</span>
    <span aria-label="下一页"><span class="ev_paging_right_arrow">›</span></span></div></div></section>
    <button onclick="window.wrong++">预订</button>"""
    for count, size, outer in [(20, 30, 0), (20, 10, 0), (41, 30, 0), (21, 10, 0),
                               (20, 10, 210), (31, 30, 298), (31, 30, 350),
                               (11, 10, 350), (21, 10, 210), (16, 10, 210)]:
        expected = ['R-%02d' % i for i in range(count)]
        body = markup
        if outer:
            # A short page can be scrolled by the enclosing dialog instead of the grid.
            body = body.replace('<section>', f'<main style="height:{outer}px;overflow:auto"><section>')
            body = body.replace('</section>', '</section><div style="height:36px"></div></main>')
        page.expression("document.open(); document.write(" + json.dumps(body) + "); document.close()")
        page.evaluate("""([entries, size]) => {
          window.wrong = 0; window.turns = 0;
          const root = document.querySelector('section'), next = root.querySelector('[aria-label]');
          root.querySelector('.ev_paging_count').textContent = '总记录数: ' + entries.length;
          root.querySelector('.ev_select').textContent = size + ' 条/页';
          function draw(n) {
            const grid = root.querySelector('#rooms');
            grid.innerHTML = entries.slice((n-1)*size, n*size).map(x =>
              '<div class="room"><span>'+x+'</span>'+'<div class="slot"></div>'.repeat(24)+'</div>').join('');
            root.querySelector('.ev_paging_selected').textContent = n;
            next.style.cursor = n*size < entries.length ? 'pointer' : 'default';
            next.onclick = () => {
              if (n*size >= entries.length) { window.wrong++; return; }
              window.turns++; root.querySelector('.ev_paging_selected').textContent = n+1;
              setTimeout(() => draw(n+1), 1050);
            };
          }
          draw(1);
        }""", [expected, size])
        if outer == 298:
            # The footer is outside the visible part of the dialog. No click is permitted.
            try:
                b.list_rooms()
            except RuntimeError as e:
                assert '无法确认下一页' in str(e), str(e)
            else:
                raise AssertionError('hidden pager must not produce a partial result')
            assert page.expression('[window.wrong,window.turns]') == [0, 0]
            print('PASS: clipped pager rejected', flush=True)
            continue
        actual = b.list_rooms()
        assert actual == expected, ('pagination', count, size, outer, len(actual))
        assert page.expression('[window.wrong,window.turns]') == [0, (count-1)//size]
        print('PASS: paginated room list', count, size, outer, flush=True)
    (out/'result.json').write_text(json.dumps(results,indent=2),encoding='utf-8')
    print('PASS: complete lists and explicit clipped-list failures through real read_rooms; '+str(out), flush=True)
finally:
    bridge.stdin.write('{"close":true}\n')
    bridge.stdin.flush()
    bridge.stdin.close()
    bridge.wait(timeout=15)
    if bridge.returncode:
        raise RuntimeError(bridge.stderr.read())
