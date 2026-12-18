import { assert, test } from './testlib.js';
import { EcsEvent, World, defineComponent } from '../core.js';
import { composeScheduler, Systems } from '../systems.js';
import { addScriptTickPhase } from '../scriptsPhasesExtra.js';
import { makeScriptRouter } from '../adapters/scriptRouter.js';

const Position = defineComponent('FailFastPosition', { x: 0 });
class Hit extends EcsEvent {}

test('scheduler failure aborts only opted-in worlds and leaves tick bookkeeping clean', () => {
  const failure = new Error('scheduler failed');
  for (const failFast of [false, true]) {
    const calls = [];
    const world = new World({ seed: 1, failFast, onTick: () => calls.push('onTick') });
    const actor = world.create();
    world.add(actor, Position);
    world.setScheduler(w => {
      w.set(actor, Position, { x: 2 });
      w.remove(actor, Position);
      w.command(() => calls.push('deferred'));
      throw failure;
    });

    if (failFast) {
      assert.equal(assert.throws(() => world.tick(1)), failure);
      assert.deepEqual(calls, []);
      assert.equal(world.get(actor, Position).x, 2);
      assert.equal(world.changed(actor, Position), false);
      assert.deepEqual(world.pendingOps(), []);
      assert.equal(world.remove(actor, Position), true);
      assert.equal(world.has(actor, Position), false);
      world.setScheduler(() => {});
      world.tick(1);
      assert.deepEqual(calls, ['onTick']);
    } else {
      world.tick(1);
      assert.deepEqual(calls, ['deferred', 'onTick']);
      assert.equal(world.has(actor, Position), false);
    }
  }
});

test('a composed scheduler propagates the same failure and stops later systems and phases', ctx => {
  const failure = new Error('system failed');
  const phase = Systems.phase('test:fail-fast');
  ctx.after(() => phase.clear());
  const calls = [];
  phase.order(() => calls.push('before'), () => { throw failure; }, () => calls.push('after'));
  const build = (opts = {}) => World.create({ seed: 1, ...opts })
    .withScheduler('test:fail-fast', () => calls.push('next phase')).build();

  assert.equal(assert.throws(() => build({ failFast: true }).tick(0)), failure);
  assert.deepEqual(calls, ['before']);
  calls.length = 0;
  build().tick(0);
  assert.deepEqual(calls, ['before', 'after', 'next phase']);
});

test('fail-fast preserves the thrown value and the original strict-handler exception', () => {
  const world = new World({ seed: 1, strict: true, failFast: true });
  const failure = new Error('strict handler failed');
  const actor = world.create();
  world.add(actor, Position);
  world.onStrictError(() => { throw failure; });
  world.setScheduler(w => w.remove(actor, Position));
  assert.equal(assert.throws(() => world.tick(1)), failure);
  assert.equal(world.has(actor, Position), true);

  world.setScheduler(() => { throw undefined; });
  assert.equal(assert.throws(() => world.tick(1)), undefined);
});

test('string and concrete events stop at the throwing listener only in opted-in worlds', () => {
  const failure = new Error('listener failed');
  for (const [key, message] of [['hit', 'hit'], [Hit, new Hit()]]) {
    for (const failFast of [false, true]) {
      const world = new World({ seed: 1, failFast });
      const calls = [];
      world.on(key, () => calls.push('before'));
      world.on(key, () => { throw failure; });
      world.on(key, () => calls.push('after'));
      if (failFast) {
        assert.equal(assert.throws(() => world.emit(message)), failure);
        world.setScheduler(w => w.emit(message));
        assert.equal(assert.throws(() => world.tick(1)), failure);
        assert.deepEqual(calls, ['before', 'before']);
      } else {
        assert.equal(world.emit(message), 2);
        assert.deepEqual(calls, ['before', 'after']);
      }
    }
  }
});

test('deferred failures stop the flush and discard nested commands in an opted-in world', () => {
  for (const failFast of [false, true]) {
    const world = new World({ seed: 1, failFast });
    const calls = [];
    const actor = world.create();
    world.setScheduler(w => {
      w.command(() => {
        calls.push('before');
        w.command(() => calls.push('nested'));
      });
      w.command(['set', actor, Position, { x: 2 }]);
      w.command(() => calls.push('after'));
    });
    if (failFast) {
      assert.throws(() => world.tick(1), Error, /set: entity lacks component/);
      assert.deepEqual(calls, ['before']);
      assert.deepEqual(world.pendingOps(), []);
      world.add(actor, Position);
      assert.equal(world.remove(actor, Position), true);
      assert.equal(world.changed(actor, Position), true);
    } else {
      world.tick(1);
      assert.deepEqual(calls, ['before', 'after']);
      assert.equal(world.pendingOps().length, 1);
    }
    world.setScheduler(() => {});
    world.tick(1);
    assert.deepEqual(calls, failFast ? ['before'] : ['before', 'after', 'nested']);
  }
});

test('built-in scripted phases and the existing script router honor the world option', ctx => {
  const phase = 'test:fail-fast-extra-script';
  ctx.after(() => Systems.phase(phase).clear());
  addScriptTickPhase(phase, 'onExtra');
  const failure = new Error('script failed');
  const world = World.create({ seed: 1, failFast: true }).useScripts().build();
  ctx.after(() => world.scripts.clear());
  const actor = world.create();
  world.scripts.register('brokenFactory', () => { throw failure; });
  world.addScript(actor, 'brokenFactory');
  assert.equal(assert.throws(() => world.tick(0)), failure);

  world.script('brokenHooks', {
    onTick() { throw failure; },
    onExtra() { throw failure; },
    hit() { throw failure; },
  });
  world.addScript(actor, 'brokenHooks');
  assert.equal(assert.throws(() => world.tick(0)), failure);

  world.setScheduler(composeScheduler(phase));
  assert.equal(assert.throws(() => world.tick(0)), failure);

  makeScriptRouter({ hit: () => [actor] })(world);
  assert.equal(assert.throws(() => world.emit('hit')), failure);
});
