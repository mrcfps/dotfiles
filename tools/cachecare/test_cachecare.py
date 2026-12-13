import argparse
import contextlib
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cachecare as c


class CacheTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve()
        self.root = self.home / "Projects"
        self.root.mkdir()
        self.args = argparse.Namespace(
            command="auto",
            colima=False,
            threshold=80,
            days=14,
            verbose=False,
            root=[self.root],
        )
        self.busy = {self.home / "another-file"}
        for mock in (
            patch.object(c, "HOME", self.home),
            patch.object(c, "usage", return_value=(80, 20)),
            patch.object(c, "active_paths", return_value=self.busy),
        ):
            mock.start()
            self.addCleanup(mock.stop)
        self.go = self.file("Library/Caches/go-build/aa/" + "a" * 64 + "-d")

    def file(self, rel):
        path = self.home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("test")
        os.utime(path, (1, 1))
        return path

    def run_clean(self):
        with contextlib.redirect_stdout(io.StringIO()):
            c.clean(self.args)

    def test_threshold_and_preview(self):
        with patch.object(c, "usage", return_value=(79, 100)):
            self.run_clean()
        self.assertTrue(self.go.exists())
        self.args.command = "preview"
        self.run_clean()
        self.assertTrue(self.go.exists())
        self.args.command = "auto"
        self.run_clean()
        self.assertFalse(self.go.exists())

    def test_preserves_unrelated_files(self):
        paths = [
            self.file(name)
            for name in [
                "Library/Caches/go-build/notes",
                "Projects/.cache/migration/data",
                "Projects/node_modules/dep",
                "Library/Caches/Homebrew/downloads/" + "a" * 64 + "--x.incomplete",
                "Projects/target/debug/incremental/data",
            ]
        ]
        self.busy.add(self.go)
        self.run_clean()
        self.assertTrue(all(p.exists() for p in paths + [self.go]))

    def test_symlink(self):
        target = self.file("important")
        self.go.unlink()
        self.go.symlink_to(target)
        self.run_clean()
        self.assertTrue(target.exists() and self.go.is_symlink())

    def test_npx_age_and_busy(self):
        name = ".npm/_npx/" + "b" * 16
        lock = self.file(name + "/package-lock.json")
        data = self.file(name + "/node_modules/dep")
        for path in [data.parent, lock.parent]:
            os.utime(path, (1, 1))
        data.touch()
        self.run_clean()
        self.assertTrue(lock.exists())
        os.utime(data, (1, 1))
        self.busy.add(data)
        self.run_clean()
        self.assertTrue(lock.exists())
        self.busy.remove(data)
        self.run_clean()
        self.assertFalse(lock.parent.exists())

    def test_colima_only_prunes_local_builder(self):
        with (
            patch.object(c.Path, "is_socket", return_value=True),
            patch.object(c, "safe", return_value=True),
            patch.object(c.os, "access", return_value=True),
            patch.object(c.subprocess, "run") as run,
        ):
            c.colima(14, False)
            run.assert_not_called()
            c.colima(14, True)
            cmd = run.call_args.args[0]
            self.assertEqual(
                cmd[1:],
                [
                    "--host",
                    f"unix://{self.home}/.colima/default/docker.sock",
                    "builder",
                    "prune",
                    "--all",
                    "--force",
                    "--filter",
                    "until=336h",
                ],
            )
            self.assertNotIn("DOCKER_CONTEXT", run.call_args.kwargs["env"])

    def test_git_safety(self):
        def git(*args):
            subprocess.run(["git", *args], cwd=self.root, check=True)

        git("init", "-q")
        self.file("Projects/package.json")
        self.file("Projects/.gitignore").write_text(".next/\n.turbo/\n")
        tracked = self.file("Projects/.next/cache/file")
        generated = self.file("Projects/.turbo/cache/file")
        git("add", "-f", ".next/cache/file")
        for path in (tracked, generated):
            os.utime(path.parent, (1, 1))
        self.run_clean()
        self.assertTrue(tracked.exists())
        self.assertFalse(generated.exists())


if __name__ == "__main__":
    unittest.main()
