import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('operations', Path(__file__).resolve().parents[1] / 'deploy/operations.py')
operations = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operations)


class WatchdogTests(unittest.TestCase):
    def test_debounce_repeat_and_recovery(self):
        incidents = operations.Incidents()
        sent = []
        notify = lambda text: sent.append(text) or True
        self.assertEqual(incidents.update(['网站故障'], 1000, notify), [])
        incidents.update(['网站故障'], 1030, notify)
        self.assertEqual(sent, [])
        self.assertEqual(incidents.update(['网站故障'], 1060, notify), ['网站故障'])
        self.assertEqual(len(sent), 1)
        incidents.update(['网站故障'], 1090, notify)
        self.assertEqual(len(sent), 1)
        incidents.update(['网站故障'], 2900, notify)
        self.assertEqual(len(sent), 2)
        incidents.update([], 3200, notify)
        incidents.update([], 3230, notify)
        self.assertEqual(incidents.update([], 3260, notify), [])
        self.assertTrue(sent[-1].startswith('已恢复'))

    def test_failed_email_retries_without_flooding_and_survives_restart(self):
        incidents = operations.Incidents()
        attempts = []
        notify = lambda text: attempts.append(text) or False
        for now in (1000, 1030, 1060, 1090):
            incidents.update(['备份失败'], now, notify)
        self.assertEqual(len(attempts), 1)
        restored = operations.Incidents(incidents.entries)
        restored.update(['备份失败'], 1360, notify)
        self.assertEqual(len(attempts), 2)


if __name__ == '__main__':
    unittest.main()
