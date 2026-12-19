"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  homeIsWhitelisted,
  addHomeScenes,
} = require("../src/cloud/init-projects");

test("home whitelist matches numeric API IDs against string config IDs", () => {
  assert.equal(homeIsWhitelisted(12345, ["12345"]), true);
  assert.equal(homeIsWhitelisted("12345", [12345]), true);
});

test("home whitelist excludes non-matching IDs", () => {
  assert.equal(homeIsWhitelisted(12345, ["67890"]), false);
});

test("empty home whitelist includes every home", () => {
  assert.equal(homeIsWhitelisted(12345, undefined), true);
  assert.equal(homeIsWhitelisted(12345, []), true);
});

function sceneManager() {
  const queriedHomes = [];
  return {
    queriedHomes,
    devices: [],
    async getSceneList(homeID) {
      queriedHomes.push(homeID);
      return [{ id: "scene-1", name: "Open all", category: "scene" }];
    },
  };
}

test("home scenes are not fetched or registered by default", async () => {
  const dm = sceneManager();

  await addHomeScenes(dm, [12345], {}, () => {});

  assert.deepEqual(dm.queriedHomes, []);
  assert.deepEqual(dm.devices, []);
});

test("home scenes are registered when exposeScenes is enabled", async () => {
  const dm = sceneManager();

  await addHomeScenes(dm, [12345, 67890], { exposeScenes: true }, () => {});

  assert.deepEqual(dm.queriedHomes, [12345, 67890]);
  assert.deepEqual(dm.devices, [
    { id: "scene-1", name: "Open all", category: "scene" },
    { id: "scene-1", name: "Open all", category: "scene" },
  ]);
});
