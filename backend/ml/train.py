"""Train portable models from recordings or explicitly labelled simulation datasets."""
import argparse
import json
import math
import os
from pathlib import Path
import sys
from datetime import datetime, timezone
from uuid import uuid4

import numpy as np
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import balanced_accuracy_score, confusion_matrix, mean_absolute_error, precision_score, recall_score
from sklearn.model_selection import GroupShuffleSplit
from sklearn.preprocessing import StandardScaler

FEATURES = {
    "ble-proximity": ["meanRssi", "stdRssi", "minRssi", "maxRssi", "rssiSlope", "sampleCount", "windowSeconds"],
    "early-separation": ["distanceRatio", "marginMeters", "outwardSpeed", "distanceStd", "combinedAccuracy", "windowSeconds"],
    "checkpoint-arrival": ["segmentPosition", "checkpointCount", "previousSegmentSeconds", "hourSin", "hourCos"],
}


class TrainingError(ValueError):
    pass


class QualityGateError(TrainingError):
    def __init__(self, message, metrics, example_scores):
        super().__init__(message)
        self.metrics = metrics
        self.example_scores = example_scores


def load_dataset(path, allow_simulated=False):
    data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise TrainingError("Use a dataset exported by the Within Limits recording tools.")
    kind = data.get("kind")
    origins = ("device-recordings", "simulated-scenarios") if allow_simulated else ("device-recordings",)
    if data.get("schemaVersion") != 1 or data.get("dataOrigin") not in origins or kind not in FEATURES or data.get("featureNames") != FEATURES[kind]:
        raise TrainingError("Use a dataset exported by the Within Limits recording tools.")
    rows = data.get("samples")
    if not isinstance(rows, list) or len(rows) > 100000:
        raise TrainingError("Expected at most 100,000 recorded samples.")
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("features"), dict):
            raise TrainingError("Each sample must contain a feature object.")
        if not isinstance(row.get("recordingId"), str) or not row["recordingId"]:
            raise TrainingError("Every sample needs a recording ID for leakage-free evaluation.")
        if any(type(row["features"].get(name)) not in (int, float) or not math.isfinite(row["features"][name]) for name in FEATURES[kind]):
            raise TrainingError("Features must contain finite recorded measurements.")
        label = row.get("label")
        if kind == "ble-proximity" and label not in ("near", "far"):
            raise TrainingError("BLE training requires independent near/far labels.")
        if kind == "early-separation" and (type(label) is not int or label not in (0, 1)):
            raise TrainingError("Separation training requires complete future GPS outcomes.")
        if kind == "checkpoint-arrival" and (type(label) not in (int, float) or not math.isfinite(label) or not 10 <= label <= 14400
                                             or not isinstance(row.get("scope"), str) or not row["scope"]
                                             or not isinstance(row.get("segment"), str) or ">" not in row["segment"]):
            raise TrainingError("Arrival training requires actual segment durations and a route scope.")
    return data


def matrix(rows, kind):
    return np.asarray([[row["features"][name] for name in FEATURES[kind]] for row in rows], dtype=float)


def split_recordings(x, y, groups, classification):
    for train, test in GroupShuffleSplit(n_splits=30, test_size=0.25, random_state=42).split(x, y, groups):
        if not classification or (len(np.unique(y[train])) == 2 and len(np.unique(y[test])) == 2):
            return train, test
    raise TrainingError("Record more sessions of both outcomes so complete recordings can be held out.")


def export_forest(forest, classifier):
    trees = []
    for estimator in forest.estimators_:
        tree = estimator.tree_
        nodes = []
        for index in range(tree.node_count):
            if tree.children_left[index] == -1:
                value = tree.value[index][0]
                nodes.append({"feature": -1, "value": value.tolist() if classifier else float(value[0])})
            else:
                nodes.append({"feature": int(tree.feature[index]), "threshold": float(tree.threshold[index]),
                              "left": int(tree.children_left[index]), "right": int(tree.children_right[index])})
        trees.append(nodes)
    return {"type": "forest-classifier" if classifier else "forest-regressor", "trees": trees}


def binary_metrics(y, predicted):
    tn, fp, fn, tp = confusion_matrix(y, predicted, labels=[0, 1]).ravel()
    return {"balancedAccuracy": float(balanced_accuracy_score(y, predicted)),
            "precision": float(precision_score(y, predicted, zero_division=0)),
            "recall": float(recall_score(y, predicted, zero_division=0)),
            "falseAlertRate": float(fp / max(1, fp + tn)),
            "missedEventRate": float(fn / max(1, fn + tp))}


def train_classifier(data, examples=None):
    kind, rows = data["kind"], data["samples"]
    if len(rows) < 100 or len({row["recordingId"] for row in rows}) < 8:
        raise TrainingError("Record at least 100 usable windows across 8 separate recordings before training.")
    x = matrix(rows, kind)
    y = np.asarray([int(row["label"] == "far") if kind == "ble-proximity" else row["label"] for row in rows])
    if min(np.bincount(y, minlength=2)) < 20:
        raise TrainingError("Collect at least 20 usable windows of each class.")
    groups = np.asarray([row["recordingId"] for row in rows])
    train, test = split_recordings(x, y, groups, True)
    if kind == "ble-proximity":
        model = RandomForestClassifier(n_estimators=64, max_depth=7, min_samples_leaf=3, class_weight="balanced_subsample", random_state=42, n_jobs=1)
        model.fit(x[train], y[train])
        predicted = (model.predict_proba(x[test])[:, 1] >= 0.5).astype(int)
    else:
        scaler = StandardScaler().fit(x[train])
        model = LogisticRegression(class_weight="balanced", max_iter=1000, random_state=42)
        model.fit(scaler.transform(x[train]), y[train])
        # Evaluate the same threshold used for runtime early warnings.
        predicted = (model.predict_proba(scaler.transform(x[test]))[:, 1] >= 0.75).astype(int)
    metrics = binary_metrics(y[test], predicted)
    if all("baseline" in row for row in rows):
        baseline = np.asarray([int(row["baseline"] == "far") if kind == "ble-proximity" else row["baseline"] for row in rows])
        metrics["baseline"] = binary_metrics(y[test], baseline[test])
    metrics.update({"heldOutSamples": len(test), "heldOutRecordings": len(set(groups[test])), "recordings": len(set(groups))})
    example_scores = []
    if examples:
        inputs = matrix(examples, kind)
        if kind == "early-separation":
            inputs = scaler.transform(inputs)
        example_scores = model.predict_proba(inputs)[:, 1].tolist()
    if metrics["balancedAccuracy"] < 0.7 or metrics["precision"] < 0.65 or metrics["recall"] < 0.6:
        raise QualityGateError("Held-out accuracy, precision or recall is insufficient.", metrics, example_scores)
    if "baseline" in metrics and (metrics["balancedAccuracy"] + 0.03 < metrics["baseline"]["balancedAccuracy"] or metrics["falseAlertRate"] > metrics["baseline"]["falseAlertRate"] + 0.05):
        raise QualityGateError("Model did not preserve the current forecast's quality.", metrics, example_scores)
    # After honest held-out evaluation, refit on all independently grouped recordings.
    if kind == "ble-proximity":
        model.fit(x, y)
        portable = export_forest(model, True)
    else:
        scaler = StandardScaler().fit(x)
        model.fit(scaler.transform(x), y)
        portable = {"type": "logistic", "mean": scaler.mean_.tolist(), "scale": scaler.scale_.tolist(),
                    "coefficients": model.coef_[0].tolist(), "intercept": float(model.intercept_[0])}
    return {"model": portable, "metrics": metrics, **({"classes": ["near", "far"]} if kind == "ble-proximity" else {})}


def train_arrivals(data):
    models, metrics, failures = {}, {}, {}
    for scope in sorted({row["scope"] for row in data["samples"]}):
        rows = [row for row in data["samples"] if row["scope"] == scope]
        if len(rows) < 30 or len({row["recordingId"] for row in rows}) < 6:
            failures[scope] = "Needs 30 segment samples across 6 separate journey recordings."
            continue
        x, y = matrix(rows, data["kind"]), np.asarray([row["label"] for row in rows], dtype=float)
        groups = np.asarray([row["recordingId"] for row in rows])
        train, test = split_recordings(x, y, groups, False)
        medians = {segment: float(np.median([y[index] for index in train if rows[index]["segment"] == segment]))
                   for segment in {rows[index]["segment"] for index in train}}
        if any(rows[index]["segment"] not in medians for index in test):
            failures[scope] = "Record every route segment in separate journeys."
            continue
        model = RandomForestRegressor(n_estimators=64, max_depth=7, min_samples_leaf=3, random_state=42, n_jobs=1)
        model.fit(x[train], y[train])
        estimates = model.predict(x[test])
        error = float(mean_absolute_error(y[test], estimates))
        baseline = float(mean_absolute_error(y[test], [medians[rows[index]["segment"]] for index in test]))
        if error > max(10, baseline * 1.1):
            failures[scope] = f"Model MAE {error:.1f}s exceeds segment-median baseline {baseline:.1f}s."
            continue
        metrics[scope] = {"maeSeconds": error, "baselineMaeSeconds": baseline,
                          "heldOutSamples": len(test), "heldOutRecordings": len(set(groups[test])), "recordings": len(set(groups))}
        spread = float(np.quantile(np.abs(y[test] - estimates), 0.9))
        model.fit(x, y)
        models[scope] = {**export_forest(model, False), "errorSeconds": max(30, spread),
                         "segments": sorted(medians), "sampleCount": len(rows)}
    if not models:
        raise TrainingError(f"No route has enough validated real journeys: {json.dumps(failures)}")
    return {"modelsByScope": models, "metrics": metrics, "untrainedRoutes": failures}


def train(data, examples=None):
    trained = train_arrivals(data) if data["kind"] == "checkpoint-arrival" else train_classifier(data, examples)
    simulated = data.get("dataOrigin") == "simulated-scenarios"
    return {"schemaVersion": 1, "kind": data["kind"], "featureNames": data["featureNames"],
            "dataOrigin": data["dataOrigin"], "validated": True, "version": ("simulation-" if simulated else "") + str(uuid4()),
            "simulation": simulated, "validationScope": "simulated-holdout" if simulated else "device-recording-holdout",
            "trainedAt": datetime.now(timezone.utc).isoformat(), "sampleCount": len(data["samples"]), **trained}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="JSON dataset exported from the backend")
    parser.add_argument("--output", required=True, help="Portable model JSON destination")
    parser.add_argument("--simulation", action="store_true", help="Allow labelled simulated data and write a demo model")
    parser.add_argument("--examples", help="Optional examples for scoring a simulation candidate even if it fails validation")
    args = parser.parse_args()
    try:
        data = load_dataset(args.data, args.simulation)
        if args.simulation and data["dataOrigin"] != "simulated-scenarios":
            raise TrainingError("Use --simulation only with an explicitly simulated dataset.")
        if args.examples and not args.simulation:
            raise TrainingError("Example scoring requires simulation mode.")
        examples = load_dataset(args.examples, True) if args.examples else None
        if examples and (examples["dataOrigin"] != "simulated-scenarios" or examples["kind"] != data["kind"]):
            raise TrainingError("Examples must use the same simulated model kind.")
        model = train(data, examples["samples"] if examples else None)
        destination = Path(args.output)
        if model["simulation"] and not destination.resolve().is_relative_to(Path(__file__).resolve().parents[1] / ".private/ml-simulation/models"):
            raise TrainingError("Simulation models belong in backend/.private/ml-simulation/models, separate from live models.")
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_name(f".{destination.name}.{uuid4()}.tmp")
        temporary.write_text(json.dumps(model, allow_nan=False), encoding="utf-8")
        os.replace(temporary, destination)
        print(json.dumps({"state": "simulation-ready" if model["simulation"] else "ready", "dataOrigin": model["dataOrigin"], "kind": model["kind"], "samples": model["sampleCount"], "metrics": model["metrics"]}))
    except QualityGateError as error:
        if args.simulation:
            print(json.dumps({"state": "baseline-selected", "reason": str(error), "metrics": error.metrics,
                              "exampleScores": error.example_scores, "dataOrigin": data["dataOrigin"]}))
        else:
            print(f"Training not published: {error} Metrics: {json.dumps(error.metrics)}", file=sys.stderr)
        return 2
    except (TrainingError, ValueError, OSError) as error:
        print(f"Training not published: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
