import asyncio
import json
import os
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, Mock, patch

from bridge import Bridge, configure_moss
from mock_moss import MockMoss
from zhihu_search import ZhihuSearch, parse, spoken_query, configured

ROW = dict(Title='测试', AuthorName='作者', Url='https://www.zhihu.com/answer/123?utm_source=test',
           ContentText='<em>内容</em>', CommentInfoList=['private'])
QUESTION = '小七，请在知乎上搜一下软件工程学习方法。'


class SearchTests(unittest.IsolatedAsyncioTestCase):
    def test_explicit_public_only(self):
        self.assertEqual(spoken_query(QUESTION), '软件工程学习方法')
        self.assertEqual(spoken_query('知乎上怎么看自动驾驶？'), '怎么看自动驾驶')
        for text in ['别搜知乎天气', '查一下我的资料', '提醒我去知乎搜索', '知乎是做什么的',
                     '请在知乎搜我的密码', '知乎搜索 --help', '给当前工作会话提交任务查询知乎',
                     '查知乎我的记忆', '查知乎' + '话' * 150]:
            self.assertIsNone(spoken_query(text))

    def test_safe_sources(self):
        bad = dict(ROW, Url='https://www.zhihu.com.evil.test/p/5')
        result = parse({'Data': {'Items': [bad, ROW, ROW]}})
        self.assertEqual(result['sources'], [dict(title='测试', author='作者', summary='内容',
                                                   url='https://www.zhihu.com/answer/123')])
        self.assertFalse(parse({'data': {'Items': []}})['has_evidence'])
        with self.assertRaises(ValueError):
            parse({'not': 'search'})

    def test_no_private_error_output(self):
        result = parse({'ok': False, 'error': {'code': 'AUTH_REQUIRED', 'message': 'sensitive'}})
        self.assertEqual(result['status'], 'auth')
        self.assertNotIn('sensitive', str(result))

    def test_default_disabled(self):
        with patch.dict(os.environ, {'QI_ZHIHU_CLI': 'zhihu-cli.exe'}):
            self.assertIsNone(configured())

    async def test_minimal_environment_and_arguments(self):
        proc = Mock(returncode=0)
        proc.stdout.read = AsyncMock(side_effect=[b'{"Data":{"Items":[]}}', b''])
        proc.wait = AsyncMock(return_value=0)
        with patch.dict(os.environ, {'MOSS_API_KEY': 'private', 'ZHIHU_ACCESS_SECRET': 'private'}), \
                patch('asyncio.create_subprocess_exec', return_value=proc) as spawn:
            search = ZhihuSearch(Path('zhihu-cli.exe').absolute())
            await search.search(QUESTION)
            self.assertEqual(spawn.call_args.args[1:5], ('search', 'zhihu', '--query', '软件工程学习方法'))
            self.assertNotIn('private', str(spawn.call_args.kwargs['env']))
            self.assertEqual(search.stats['status'], 'empty')

    async def test_timeout_and_blocked(self):
        search = ZhihuSearch(Path('zhihu-cli.exe'))
        search._run = AsyncMock(side_effect=TimeoutError)
        self.assertEqual((await search.search('普通闲聊'))['status'], 'blocked')
        search._run.assert_not_awaited()
        self.assertEqual((await search.search(QUESTION))['status'], 'timeout')

    async def test_existing_tools_preserved(self):
        async def names(enabled):
            mock = MockMoss()
            mock.send = AsyncMock(wraps=mock.send)
            await configure_moss(mock, 'test', memory=True, knowledge=True, reminders=True, dsh=True, zhihu=enabled)
            return [t['name'] for t in json.loads(mock.send.await_args_list[1].args[0])['session']['tools']]
        self.assertCountEqual(await names(True), [*await names(False), 'search_zhihu'])


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.send = AsyncMock()
        self.search = ZhihuSearch(Path('zhihu-cli.exe'))
        self.search._run = AsyncMock(return_value=parse({'Data': {'Items': [ROW]}}))
        self.b = Bridge(AsyncMock(), self.send, zhihu=self.search, voice_id='v')
        self.b.listening = True
        await self.event('input.speech.started')
        await self.event('input.speech.stopped')
        self.call = dict(name='search_zhihu', call_id='s', type='function_call', arguments='{"query":"private"}')

    async def event(self, action, **data):
        await self.b.on_moss(json.dumps(dict(action=action, data=data)))

    async def test_only_transcript_and_one_charge(self):
        await self.event('response.function_call_arguments.done', **self.call)
        await self.event('input.transcript.done', text=QUESTION)
        await self.event('response.done', response={'output': [self.call, dict(self.call, call_id='two')]})
        await asyncio.gather(*self.b.memory_tasks)
        self.search._run.assert_awaited_once_with('软件工程学习方法')
        self.assertNotIn('private', str(self.send.await_args_list))
        await self.event('conversation.item.created', item=dict(type='function_call_output', call_id='s'))
        self.assertEqual(json.loads(self.send.await_args.args[0])['action'], 'response.create')

    async def test_no_memory_or_dsh_write(self):
        self.b.memory = Mock(governed=True)
        self.b.dsh = Mock(invoke=AsyncMock())
        await self.event('input.transcript.done', text=QUESTION)
        self.b.start_dsh(dict(name='qi_submit_task', call_id='x', arguments={}))
        await asyncio.gather(*self.b.dsh_calls.values())
        self.b.dsh.invoke.assert_not_called()
        self.assertIsNone(self.b.memory_result)

    async def test_interrupt_cancels_search(self):
        started = asyncio.Event()

        async def wait(query):
            started.set()
            await asyncio.Future()

        self.search._run = wait
        await self.event('input.transcript.done', text=QUESTION)
        await self.event('response.function_call_arguments.done', **self.call)
        await asyncio.wait_for(started.wait(), 1)
        await self.event('input.speech.started')
        await asyncio.gather(*self.b.memory_tasks, return_exceptions=True)
        self.send.assert_not_awaited()
        self.assertFalse(self.b.pending_results)

    async def test_cancelled_call_not_replayed(self):
        await self.event('input.transcript.done', text=QUESTION)
        await self.event('response.function_call.cancel_requested', call_id='s')
        await self.event('response.done', response={'output': [self.call]})
        self.search._run.assert_not_awaited()
        self.assertFalse(self.b.memory_tasks)
