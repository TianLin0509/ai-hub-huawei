'use strict';

// A newer read of the same resource supersedes the old one. A caller waiting to
// restore a user's model must also wait for that newer result, even if the old
// IPC finishes first. Completed reads are never reused.
function latestLaunchRead() {
  const pending = new Map();
  return function read(key, load) {
    const previous = pending.get(key);
    let follow;
    const result = new Promise((resolve, reject) => {
      follow = resolve;
      const current = () => pending.get(key) === resolve;
      pending.set(key, resolve);
      Promise.resolve().then(() => load(current)).then(
        value => { if (current()) { pending.delete(key); resolve(value); } },
        error => { if (current()) { pending.delete(key); reject(error); } }
      );
    });
    if (previous && previous !== follow) previous(result);
    return result;
  };
}

module.exports = { latestLaunchRead };
