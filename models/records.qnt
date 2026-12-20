module records {
  type File = str
  type Test = str
  type Contents = File -> int
  type Record = { inputs: Contents, base: Contents, failed: bool }

  pure val FILES: Set[File] = Set("a", "b", "c")
  pure val TESTS: Set[Test] = Set("t1", "t2")
  pure val VALUES: Set[int] = Set(0, 1, 2)

  pure def reads(t: Test, c: Contents): Set[File] =
    if (t == "t1") {
      if (c.get("a") == 1) Set("a", "b") else Set("a")
    } else {
      if (c.get("c") == 1) Set("c", "b") else Set("c")
    }

  pure def passes(t: Test, c: Contents): bool =
    reads(t, c).forall(f => c.get(f) != 2)

  var base: Contents
  var work: Contents
  var rec: Test -> Set[Record]
  var lastOk: bool
  var wasted: bool
  var lost: bool

  pure def diff(b: Contents, w: Contents): Set[File] =
    FILES.filter(f => b.get(f) != w.get(f))

  pure def snapshot(files: Set[File], w: Contents): Contents =
    files.mapBy(f => w.get(f))

  pure def adopted(adoption: str, r: Record, b: Contents, w: Contents): bool =
    val unchanged = r.inputs.keys().forall(f => diff(b, w).contains(f) or r.inputs.get(f) == w.get(f))
    if (adoption == "digest") {
      unchanged
    } else if (adoption == "digestAndBase") {
      unchanged and r.base == b
    } else {
      true
    }

  pure def selected(adoption: str, markFailed: bool, t: Test, recs: Test -> Set[Record], b: Contents, w: Contents): bool =
    recs.get(t).forall(r =>
      not(adopted(adoption, r, b, w)) or r.inputs.keys().exists(f => diff(b, w).contains(f))
        or (markFailed and r.failed)
    )

  action init = {
    nondet c = FILES.setOfMaps(VALUES).oneOf()
    start(c)
  }

  action start(c: Contents): bool = all {
    base' = c,
    work' = c,
    rec' = TESTS.mapBy(_ => Set()),
    lastOk' = false,
    wasted' = false,
    lost' = false,
  }

  action edit = {
    nondet f = FILES.oneOf()
    nondet v = VALUES.oneOf()
    write(f, v)
  }

  action write(f: File, v: int): bool = all {
    work' = work.set(f, v),
    base' = base,
    rec' = rec,
    lastOk' = (lastOk and work.get(f) == v),
    wasted' = wasted,
    lost' = lost,
  }

  action commit = all {
    base' = work,
    work' = work,
    rec' = rec,
    lastOk' = lastOk,
    wasted' = wasted,
    lost' = lost,
  }

  action check(adoption: str, dropAllOnFailure: bool, markFailed: bool): bool = {
    val sel = TESTS.filter(t => selected(adoption, markFailed, t, rec, base, work))
    val failed = sel.filter(t => not(passes(t, work)))
    val updated = TESTS.mapBy(t =>
      if (dropAllOnFailure and failed != Set()) {
        Set()
      } else if (failed.contains(t)) {
        val prior = rec.get(t).filter(r => adopted(adoption, r, base, work))
        val inputs = prior.fold(reads(t, work), (files, r) => files.union(r.inputs.keys()))
        Set({ inputs: snapshot(inputs, work), base: base, failed: true })
      } else if (sel.contains(t)) {
        Set({ inputs: snapshot(reads(t, work), work), base: base, failed: false })
      } else {
        rec.get(t)
      }
    )
    all {
      rec' = updated,
      lastOk' = (failed == Set()),
      wasted' = (wasted or (lastOk and diff(base, work) == Set() and sel != Set())),
      lost' = (lost or TESTS.exists(t => not(failed.contains(t)) and rec.get(t) != Set() and updated.get(t) == Set())),
      base' = base,
      work' = work,
    }
  }

  action step = any { edit, commit, check("digest", false, true) }
  action stepFailedAsPassed = any { edit, commit, check("digest", false, false) }
  action stepIgnoreInputs = any { edit, commit, check("any", false, true) }
  action stepDigestAndBase = any { edit, commit, check("digestAndBase", false, true) }
  action stepDropAllOnFailure = any { edit, commit, check("digest", true, true) }

  val sound = lastOk implies TESTS.forall(t => passes(t, work))
  val noWaste = not(wasted)
  val noLoss = not(lost)
}
