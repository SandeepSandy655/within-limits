"""Synthetic fixtures verify the pipeline; no fixture is published as a device model."""
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

from train import FEATURES, TrainingError, load_dataset, matrix, split_recordings, train

ROOT = Path(__file__).resolve().parents[1]


def fixture(kind):
    rows = []
    rng = np.random.default_rng(42)
    for recording in range(8):
        outcome = recording % 2
        for _ in range(40):
            if kind == "ble-proximity":
                mean = (-90 if outcome else -48) + float(rng.normal(0, 2))
                values = [mean, 2, mean - 3, mean + 3, 0.02, 6, 25]
                label = "far" if outcome else "near"
            else:
                values = [0.95 if outcome else 0.5, 50 if outcome else 500,
                          2 if outcome else -0.2, 5, 10, 30]
                label = outcome
            rows.append({"features": dict(zip(FEATURES[kind], values)), "label": label,
                         "recordingId": f"synthetic-test-{recording}", "baseline": label})
    return {"schemaVersion": 1, "dataOrigin": "device-recordings", "kind": kind,
            "featureNames": FEATURES[kind], "samples": rows}


def arrival_fixture():
    kind = "checkpoint-arrival"
    rows = []
    for recording in range(6):
        for trip in range(5):
            for position in (1, 2):
                duration = (180 if position == 1 else 240) + trip
                values = [position, 3, 0 if position == 1 else 180 + trip, 0, 1]
                rows.append({"features": dict(zip(FEATURES[kind], values)), "label": duration,
                             "recordingId": f"synthetic-route-test-{recording}", "scope": "route:1",
                             "segment": "entrance>middle" if position == 1 else "middle>exit"})
    return {"schemaVersion": 1, "dataOrigin": "device-recordings", "kind": kind,
            "featureNames": FEATURES[kind], "samples": rows}


class TrainingTests(unittest.TestCase):
    def runtime_predictions(self, artifact, rows, scopes=None, segments=None):
        with tempfile.TemporaryDirectory(prefix="within-limits-ml-test-") as directory:
            destination = Path(directory) / f"{artifact['kind']}.json"
            destination.write_text(json.dumps(artifact), encoding="utf-8")
            script = """const fs=require('node:fs');const data=JSON.parse(fs.readFileSync(0,'utf8'));
process.env.ML_MODEL_DIRECTORY=data.directory;const models=require('./src/services/learningModels');
process.stdout.write(JSON.stringify(data.rows.map((row,index)=>models.predict(data.kind,row,data.scopes?.[index],data.segments?.[index])?.value)));"""
            payload = {"directory": directory, "kind": artifact["kind"], "rows": rows, "scopes": scopes, "segments": segments}
            result = subprocess.run([shutil.which("node") or "node", "-e", script], input=json.dumps(payload),
                                    cwd=ROOT, text=True, capture_output=True, check=True)
            return np.asarray(json.loads(result.stdout))

    def test_holdout_keeps_whole_recordings_separate(self):
        data = fixture("ble-proximity")
        x = matrix(data["samples"], data["kind"])
        y = np.asarray([int(row["label"] == "far") for row in data["samples"]])
        groups = np.asarray([row["recordingId"] for row in data["samples"]])
        training, held_out = split_recordings(x, y, groups, True)
        self.assertFalse(set(groups[training]) & set(groups[held_out]))
        self.assertEqual(len(np.unique(y[held_out])), 2)

    def test_ble_forest_matches_the_javascript_runtime(self):
        data = fixture("ble-proximity")
        artifact = train(data)
        x = matrix(data["samples"], data["kind"])
        y = np.asarray([int(row["label"] == "far") for row in data["samples"]])
        reference = RandomForestClassifier(n_estimators=64, max_depth=7, min_samples_leaf=3,
                                           class_weight="balanced_subsample", random_state=42, n_jobs=1).fit(x, y)
        samples = data["samples"][::19]
        actual = self.runtime_predictions(artifact, [row["features"] for row in samples])
        expected = reference.predict_proba(matrix(samples, data["kind"]))[:, 1]
        np.testing.assert_allclose(actual, expected, rtol=1e-12, atol=1e-12)
        self.assertGreaterEqual(artifact["metrics"]["heldOutRecordings"], 2)

    def test_logistic_warning_probabilities_match_the_javascript_runtime(self):
        data = fixture("early-separation")
        artifact = train(data)
        x = matrix(data["samples"], data["kind"])
        y = np.asarray([row["label"] for row in data["samples"]])
        scaler = StandardScaler().fit(x)
        reference = LogisticRegression(class_weight="balanced", max_iter=1000, random_state=42).fit(scaler.transform(x), y)
        samples = data["samples"][::19]
        actual = self.runtime_predictions(artifact, [row["features"] for row in samples])
        expected = reference.predict_proba(scaler.transform(matrix(samples, data["kind"])))[:, 1]
        np.testing.assert_allclose(actual, expected, rtol=1e-12, atol=1e-12)

    def test_arrival_forest_matches_the_javascript_runtime(self):
        data = arrival_fixture()
        artifact = train(data)
        x = matrix(data["samples"], data["kind"])
        y = np.asarray([row["label"] for row in data["samples"]])
        reference = RandomForestRegressor(n_estimators=64, max_depth=7, min_samples_leaf=3, random_state=42, n_jobs=1).fit(x, y)
        samples = data["samples"][::7]
        actual = self.runtime_predictions(artifact, [row["features"] for row in samples],
                                          [row["scope"] for row in samples], [row["segment"] for row in samples])
        np.testing.assert_allclose(actual, reference.predict(matrix(samples, data["kind"])), rtol=1e-12, atol=1e-12)

    def test_invalid_dataset_and_insufficient_data_cannot_replace_a_model(self):
        with tempfile.TemporaryDirectory(prefix="within-limits-ml-reject-test-") as directory:
            source = Path(directory) / "recordings.json"
            destination = Path(directory) / "ble-proximity.json"
            data = fixture("ble-proximity")
            data["samples"] = []
            source.write_text(json.dumps(data), encoding="utf-8")
            destination.write_text("previous validated model", encoding="utf-8")
            result = subprocess.run([sys.executable, str(ROOT / "ml/train.py"), "--data", str(source), "--output", str(destination)], text=True, capture_output=True)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(destination.read_text(encoding="utf-8"), "previous validated model")
            data = fixture("early-separation")
            data["samples"][0]["features"]["outwardSpeed"] = math.nan
            source.write_text(json.dumps(data), encoding="utf-8")
            with self.assertRaises(TrainingError):
                load_dataset(source)


if __name__ == "__main__":
    unittest.main()
