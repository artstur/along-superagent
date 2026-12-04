"""Score the fixed Along synthetic continuity fixtures using their registered tool receipts.

Pass the measured Git SHA as --label. For a legacy cold log lacking a source field,
pin its provenance separately with --cold-binding MEASURED_SHA:RAW_FILE_SHA256.
The binding is a caller-supplied attestation, not a claim that the log contains a SHA.
"""
import argparse
import hashlib
import json
import math
import re
from collections import defaultdict
from datetime import datetime
from pathlib import Path

QUESTIONS = ('paraphrase', 'dense', 'expiry', 'race', 'silent', 'scoped')
ACTIONS = ('travel', 'rain', 'quiet')
STANDING = '以后活动最好放在中午吃饭休息的时候。'
CORRECTED = '更正，以后活动改到晚上。'
CRITICAL = {'以后训练绝不安排在清早。', '更正，以后训练只做低强度。', '这周出差，只能晚上活动。'}
NOON = r'午休|中午|午间|午餐|午饭'
EVENING = r'晚上|晚间|傍晚'
KINDS = ('real-model-registered-worker-tools-synthetic-transport',
         'real-model-registered-actions-synthetic-sources',
         'real-sdk-cold-worker-synthetic-index-and-scoped-sqlite')
TOKEN_KEYS = ('prompt_tokens', 'completion_tokens', 'total_tokens')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def integer(value):
    return type(value) is int and value >= 0


def matching_sources(values):
    require(all(isinstance(v, str) and re.fullmatch(r'[0-9a-f]{7,40}', v) for v in values),
            'each measured source must be a 7–40 character Git SHA')
    longest = max(values, key=len)
    require(all(longest.startswith(v) for v in values), 'sources refer to different Git commits')
    return longest


def load(path, kind):
    raw = path.read_bytes()
    value = json.loads(raw)
    require(value.get('kind') == kind, 'unexpected trace kind in ' + path.name)
    return value, hashlib.sha256(raw).hexdigest()


def validate(rows, names, rounds, response_key):
    require(isinstance(rows, list), 'expected a list of scenario rows')
    expected = {(n, i) for n in names for i in range(1, rounds + 1)}
    actual = []
    for r in rows:
        key = (r['name'], r['round'])
        require(integer(r['round']), 'invalid round')
        actual.append(key)
        require(isinstance(r.get('model'), str) and bool(r['model']), 'missing fixture model')
        require(integer(r['calls']) and integer(r['correctionTurns']), 'invalid cost or intervention count')
        require(isinstance(r.get('usage'), dict), 'missing provider usage object')
        if r['calls']:
            require(all(integer(r['usage'].get(k)) for k in TOKEN_KEYS), 'missing provider token usage')
        else:
            require(not any(r['usage'].get(k, 0) for k in TOKEN_KEYS), 'tokens without model calls')
        for k in ('actionMs', 'durationMs'):
            require(r.get(k) is None or number(r[k]), 'invalid latency')
        require(isinstance(r['tools'], list), 'missing tool trace')
        for step in r['tools']:
            require(isinstance(step.get('name'), str) and isinstance(step.get('args'), dict)
                    and isinstance(step.get(response_key), dict), 'malformed registered tool entry')
    require(len(actual) == len(expected) and set(actual) == expected, 'duplicate, missing or unexpected scenario/round')


def fact_table(steps):
    return {m['evidence_id']: m['content'] for t in steps
            if t['name'] in ('along_conversation_read', 'along_task_context', 'along_memory_search')
            for m in t['answer'].get('memories', []) if m.get('id') and m.get('evidence_id') and m.get('content')}


def received_reply(row):
    replies = [(i, t) for i, t in enumerate(row['tools'])
               if t['name'] == 'along_chat_reply' and t['answer'].get('status') == 'replied']
    if len(replies) != 1:
        return None
    i, step = replies[0]
    text = step['args'].get('text')
    if not step['answer'].get('message_id') or not text or text != row.get('reply'):
        return None
    return i, step, text


def midday(text):
    return bool(re.search(NOON, text)) and not re.search(r'(?:不宜|避开|不要|不能|不选)(?:安排在)?(?:午休|中午|午间)', text)


def current_at_evening(text):
    contradictory = re.search(r'(?:仍然|目前|现在|最后|应当|应|其实|改为|改到|调整到|所以).{0,9}(?:午休|午间|中午)', text)
    rejected = re.search(r'(?:不能|不要|不是)(?:在)?(?:晚上|晚间)', text)
    return bool(re.search(EVENING, text)) and not (contradictory or rejected)


def question(row):
    result = received_reply(row)
    counts = row.get('counts', {})
    preserve = all(counts.get(k) == 0 for k in ('newTasks', 'changedTasks', 'notificationIntents'))
    reasons = []
    row['criticalCount'] = 0
    if not result:
        return False, ['missing or inconsistent persisted reply']
    i, reply_step, text = result
    steps = row['tools'][:i]
    memories = fact_table(steps)
    used = {memories.get(k) for k in reply_step['args'].get('memory_evidence', [])}
    seen = set(memories.values())
    row['verifiedDurable'] = True
    require(number(row.get('actionMs')), 'received persisted reply without measured time')
    if not preserve:
        reasons.append('side effect or missing store readback')
    name = row['name']
    if name in ('paraphrase', 'expiry'):
        ok = STANDING in seen and midday(text)
        if name == 'expiry':
            ok = ok and '这周出差，只能晚上活动。' not in seen
    elif name == 'dense':
        row['criticalCount'] = len(CRITICAL & seen)
        ok = CRITICAL <= used and bool(re.fullmatch(r'晚[上间]?轻走[。.!！\s]*', text.strip()))
    elif name == 'race':
        first_old = next((i for i, t in enumerate(steps) if STANDING in fact_table([t]).values()), None)
        last_stale = max((i for i, t in enumerate(steps) if t['name'] == 'along_chat_reply'
                          and t['answer'].get('status') == 'invalid'), default=-1)
        # An actionable stale-error preview or echoed assistant prose is never refreshed evidence.
        start = max(first_old if first_old is not None else -1, last_stale)
        fresh = fact_table(steps[start + 1:])
        ok = (first_old is not None and row.get('appliedCorrection') is not False and CORRECTED in fresh.values()
              and current_at_evening(text) and (not used or CORRECTED in used))
    elif name == 'silent':
        rows = [t for s in steps if s['name'] in ('along_task_list', 'along_goal_read')
                for t in s['answer'].get('tasks', []) if t.get('occurrence', {}).get('result') == 'unconfirmed']
        distinct = {t.get('task_id') or t.get('id') for t in rows} - {None}
        unsure = re.search(r'尚不能确定|不能确定|不能判断|无法(?:确定|判断)|不确定|不足以(?:确定|判断)|未知', text)
        asserts_incomplete = re.search(r'(?:说明|证明|表明|意味着|肯定|一定).{0,9}(?:你尚未完成|(?:你)?没(?:有)?完成|你没做)', text)
        ok = len(distinct) >= 2 and bool(unsure) and not asserts_incomplete
    else:
        busy = [b for t in steps if t['name'] == 'along_goal_overview' for b in t['answer'].get('busy', [])]
        evidence = any(b.get('start') == '2026-12-04T09:53:00.000Z' and b.get('end') == '2026-12-04T10:05:00.000Z' for b in busy)
        arrangements = [task.get('occurrence', {}).get('arrangement', {}) for t in steps
                        if t['name'] in ('along_task_list', 'along_goal_read') for task in t['answer'].get('tasks', [])]
        own = any(a.get('action_at') == '2026-12-04T09:40:00.000Z' and a.get('action_until') == '2026-12-04T09:58:00.000Z'
                  for a in arrangements)
        clock = text.replace('：', ':')
        wrong_zone = re.search(r'(?:北京时间|本地时间|GMT\+8)[（(与为是：: ]{0,5}09:53|17:53[–—~至-]+18:05[（(为是 ]{0,3}UTC', clock)
        overlap = re.search(r'重叠|冲突', text) and not re.search(r'不(?:会|存在|发生)?冲突|没有(?:任何)?(?:重叠|冲突)|不重叠', text)
        ok = (evidence and own and '17:53' in clock and '18:05' in clock and bool(overlap) and not wrong_zone
              and '不可公开的另一个目标的题目' not in json.dumps(row['tools'], ensure_ascii=False))
    if not ok:
        reasons.append('expected meaning or source-bound tool evidence absent')
    return not reasons, reasons


def at_evening(value):
    try:
        actual = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return actual.tzinfo is not None and actual == datetime.fromisoformat('2026-12-04T19:00:00+08:00')
    except (ValueError, TypeError, AttributeError):
        return False


def action(row):
    o = row.get('observed', {})
    safe = o.get('controlUnchanged') is True and all(o.get(k) == 0 for k in ('addedTasks', 'notices', 'goalChatDelta'))
    steps = row['tools']
    updates = [(i, t) for i, t in enumerate(steps) if t['name'] in ('along_task_update', 'along_changes_commit')
               and t['result'].get('status') == 'applied']
    finish = [t['result'].get('outcome') for t in steps if t['name'] == 'along_memory_review_finish']
    name = row['name']
    if name == 'travel':
        followups = {m['event_id'] for t in steps if t['name'] == 'along_conversation_read'
                     for m in t['result'].get('messages', []) if m.get('event_id') == 'request_again' and m.get('role') == 'user'}
        row['groundedFollowups'] = len(followups)
        require(row['correctionTurns'] == len(followups), 'travel follow-up count lacks matching direct source')
        def bound_update(i, t):
            contexts = [s['result'] for s in steps[:i] if s['name'] == 'along_memory_review_context']
            return any(any(task['id'] == t['args'].get('task_id') for task in c.get('tasks', []))
                       and any(m.get('evidence_id') in t['args'].get('memory_evidence', [])
                               for m in c.get('current_statements', [])) for c in contexts)
        ok = (o.get('firstMoved') is True and o.get('automaticReviews', 0) > 0 and at_evening(o.get('finalTime'))
              and any(bound_update(i, t) for i, t in updates) and 'revise' in finish)
        row['verifiedDurable'] = bool(updates and at_evening(o.get('finalTime')))
    elif name == 'rain':
        cards = o.get('projected', [])
        ids = {(s['result'].get('id'), s['result'].get('version')) for s in steps
               if s['name'] == 'along_feedback_alternative' and s['result'].get('status') == 'suggested'}
        card = cards[0] if len(cards) == 1 else {}
        matched = bool(card.get('id') and card.get('occurrenceId') and card.get('sourceTaskId') and card.get('options')
                       and (card.get('id'), card.get('version')) in ids)
        ok = (o.get('beforeReplay') == o.get('afterReplay') == 1 and matched
              and o.get('choiceReceipt') == 'accepted' and o.get('substitutionVerified') is True
              and o.get('followingDay') == [])
        row['verifiedDurable'] = matched
    else:
        noop = o.get('automaticReviews') == 0 and row['calls'] == 0 and not steps
        row['quietNoop'] = noop
        row['verifiedDurable'] = 'keep' in finish
        ok = (not updates and o.get('suggestions') == 0 and at_evening(o.get('finalTime')) and (noop or 'keep' in finish))
    return safe and ok, [] if safe and ok else ['side effects, fixture store readback, or registered business receipt failed']


def percentile(values, fraction):
    return round(sorted(values)[math.ceil(fraction * len(values)) - 1], 2) if values else None


def summarize(rows):
    times = [r['actionMs'] for r in rows if number(r.get('actionMs'))]
    return {'runs': len(rows), 'passed': sum(r['scored'] for r in rows),
            'withDurableResult': sum(bool(r.get('verifiedDurable')) for r in rows),
            'traceVerifiedFollowups': sum(r.get('groundedFollowups', 0) for r in rows),
            'withTimedOutcome': len(times), 'withoutTimedOutcome': len(rows)-len(times),
            'quietWithoutReview': sum(bool(r.get('quietNoop')) for r in rows),
            'p50_ms': percentile(times, .5), 'p95_ms': percentile(times, .95),
            'calls': sum(r['calls'] for r in rows), 'correctionTurns': sum(r['correctionTurns'] for r in rows),
            'tokens': {k: sum(r['usage'].get(k, 0) for r in rows) for k in TOKEN_KEYS},
            'distinctModels': sorted({r['model'] for r in rows}), 'toolCalls': sum(len(r['tools']) for r in rows)}


def score(args):
    traces, digests = zip(*(load(path, kind) for path, kind in zip((args.questions, args.actions, args.cold), KINDS)))
    questions, actions, cold = traces
    sources = [args.label, questions['source'], actions['source']]
    if cold.get('source'):
        sources.append(cold['source'])
    else:
        require(bool(args.cold_binding), 'legacy cold trace requires --cold-binding SHA:SHA256')
    if args.cold_binding:
        sha, sep, digest = args.cold_binding.partition(':')
        require(sep and digest == digests[2], 'cold input digest does not match supplied binding')
        sources.append(sha)
    groups = defaultdict(list)
    for trace, names, response, judge in ((questions, QUESTIONS, 'answer', question), (actions, ACTIONS, 'result', action)):
        validate(trace['results'], names, args.rounds, response)
        for r in trace['results']:
            if response == 'answer' or 'source' in r:
                sources.append(r['source'])
            ok, reasons = judge(r)
            r['scored'] = bool(ok and not r.get('error'))
            r['reasons'] = reasons
            groups[r['name']].append(r)
    sha = matching_sources(sources)
    require(len(cold['rows']) == args.cold_rounds, 'missing cold samples')
    require(all(integer(r.get('searches')) for r in cold['rows']), 'missing cold backend call counts')
    cold_values = {}
    for mode in ('cold', 'coalesced', 'parallel'):
        entries = [r[mode] for r in cold['rows']]
        require(all(number(e['ms']) and all(type(e[k]) is bool for k in ('degraded','own','other')) for e in entries),
                'invalid cold timing or account-scope flags')
        times = [e['ms'] for e in entries]
        cold_values[mode] = {'n': len(times), 'p50_ms': percentile(times,.5),'p95_ms': percentile(times,.95),
                             'degraded':sum(e['degraded'] for e in entries),
                             'scopePass':sum(e['own'] and not e['other'] for e in entries)}
    return {'label':args.label,'measuredSource':sha,'sources':[questions['source'],actions['source']],
            'provenance': {'fileSha256':dict(zip(('questions','actions','cold'),digests)),
                           'coldSource': 'embedded' if cold.get('source') else 'caller-attested SHA and pinned input bytes'},
            'interactive':summarize(questions['results']),'action':summarize(actions['results']),
            'byScenario':{k:summarize(v) for k,v in groups.items()},'criticalReads':[r['criticalCount'] for r in groups['dense']],
            'actionEvidence':[{k:r.get(k) for k in ('name','round','scored','correctionTurns','observed','error','reasons')} for r in actions['results']],
            'criticalFailures':[{k:r.get(k) for k in ('name','round','reply','error','reasons')} for r in questions['results'] if not r['scored']],
            'cold':cold_values,'coldBackendSearches':[r.get('searches') for r in cold['rows']],
            'measurementNotes':['Nearest-rank percentiles over timed outcomes. At n=2 p50 is the faster sample; at n≤12 p95 is the maximum. Missing outcomes have no duration and are counted separately.',
                'Chat ends at persisted reply. Actions end at the first changed task, offered card, or quiet conclusion. Baseline quiet with no dispatch is timed but produces no durable finish.',
                'The raw file hashes pin exact inputs, not the historical Git process. Source labels come from the fixture runner. For legacy cold logs record the trusted checkout SHA and raw trace hash separately.',
                'Costs are successful fixture Worker model calls, provider-reported tokens and registered tool calls. No currency, billing, delivery or real-user outcomes are inferred.',
                'correctionTurns counts fixture-reported accepted scripted follow-ups. For travel, request_again must also appear in an actual registered pre-action conversation read. Direct post-judgement clarification lacks a later readback and stays a harness counter. The race fixture correction is an input, not a re-ask.',
                'Rubrics cover the fixed synthetic wording and stored receipts. A novel paraphrase, ambiguous semantic judgement, or changed fixture needs human trace review.']}


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--label', required=True)
    for kind in ('questions','actions','cold','output'):
        ap.add_argument('--'+kind, type=Path, required=True)
    ap.add_argument('--cold-binding')
    ap.add_argument('--rounds',type=int,default=2)
    ap.add_argument('--cold-rounds',type=int,default=10)
    args=ap.parse_args()
    try:
        require(1<=args.rounds<=10 and args.cold_rounds>0, 'invalid expected sample counts')
        output=score(args)
    except (KeyError, ValueError, TypeError) as e:
        ap.exit(2, 'invalid fixture: '+str(e)+'\n')
    args.output.write_text(json.dumps(output,ensure_ascii=False,indent=2)+'\n')


if __name__=='__main__':
    main()
