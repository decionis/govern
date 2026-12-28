"""Structure checks for the Govern for GitLab flow, gitlab/duo/flows/governed-merge.yml.

Every router names a component (or `end`), every agent names a prompt, every component is
reachable from the entry point, and the agents have no tools. Run from the repository root
with PyYAML: python3 gitlab/duo/test/flow_test.py
"""

import os
import unittest

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
FLOW = os.path.join(ROOT, "gitlab", "duo", "flows", "governed-merge.yml")


class FlowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(FLOW, encoding="utf-8") as handle:
            cls.flow = yaml.safe_load(handle)
        cls.components = {c["name"]: c for c in cls.flow["components"]}

    def targets(self, router):
        if "to" in router:
            return [router["to"]]
        return list(router["condition"]["routes"].values())

    def test_routers_name_components(self):
        for router in self.flow["routers"]:
            self.assertIn(router["from"], self.components)
            for target in self.targets(router):
                self.assertTrue(target == "end" or target in self.components, target)

    def test_every_component_is_reachable(self):
        edges = {}
        for router in self.flow["routers"]:
            edges.setdefault(router["from"], []).extend(self.targets(router))
        seen, todo = set(), [self.flow["flow"]["entry_point"]]
        while todo:
            name = todo.pop()
            if name in seen or name == "end":
                continue
            seen.add(name)
            todo.extend(edges.get(name, []))
        self.assertEqual(seen, set(self.components))

    def test_agents_have_prompts_and_no_tools(self):
        prompts = {p["prompt_id"] for p in self.flow["prompts"]}
        for component in self.components.values():
            if component["type"] == "AgentComponent":
                self.assertIn(component["prompt_id"], prompts)
                self.assertEqual(component["toolset"], [])

    def test_commands_and_paths_are_literal(self):
        for component in self.components.values():
            if component["type"] != "DeterministicStepComponent":
                continue
            fixed = [i for i in component["inputs"] if i["as"] in ("command", "file_path", "timeout")]
            self.assertTrue(fixed)
            for item in fixed:
                self.assertTrue(item.get("literal"), item)
                self.assertIsInstance(item["from"], str)


if __name__ == "__main__":
    unittest.main()
