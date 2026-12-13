package dev.tea.androidhelper.helper

import dev.tea.androidhelper.helper.protocol.ElementSelector
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.MatchMode
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class AccessibilityActionsTest {

    private fun expectInvalidSelector(block: () -> Unit): HelperCommandException {
        try {
            block()
            fail("Expected HelperCommandException(INVALID_SELECTOR)")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.INVALID_SELECTOR, ex.code)
            return ex
        }
        throw AssertionError("unreachable")
    }

    @Test
    fun `validate accepts valid selectors and rejects empty, anchor-only, or negative index`() {
        AccessibilityActions.validate(ElementSelector(text = "Save"))
        AccessibilityActions.validate(ElementSelector(id = "com.app:id/ok", index = 0))
        AccessibilityActions.validate(ElementSelector(label = "Close", index = 2))
        AccessibilityActions.validate(ElementSelector(elementType = "Button", anchorText = "Profile"))

        val emptyEx = expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector())
        }
        assertFalse(emptyEx.message.orEmpty().contains("anchor_text"))

        expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector(text = "   ", label = "\t"))
        }

        val anchorOnlyEx = expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector(anchorText = "Wi-Fi"))
        }
        assertTrue(anchorOnlyEx.message.orEmpty().contains("anchor_text only scopes matching"))

        val negativeIndexEx = expectInvalidSelector {
            AccessibilityActions.validate(ElementSelector(text = "Save", index = -1))
        }
        assertTrue(negativeIndexEx.message.orEmpty().contains("zero or greater"))
    }

    @Test
    fun `FieldMatcher handles blank, exact, contains, regex, and invalid regex`() {
        // Blank or null query acts as a wildcard (matches even null actual).
        val blankMatcher = FieldMatcher("   ", MatchMode.EXACT, "text")
        assertTrue(blankMatcher.matches(null))
        assertTrue(blankMatcher.matches("anything"))

        // Exact: trims both sides, case-insensitive, rejects partial matches.
        val exact = FieldMatcher("  Save  ", MatchMode.EXACT, "text")
        assertTrue(exact.matches("save"))
        assertTrue(exact.matches("  SAVE\n"))
        assertFalse(exact.matches("Save Draft"))
        assertFalse(exact.matches(null))

        // Contains: trims query, case-insensitive substring match.
        val contains = FieldMatcher("Draft", MatchMode.CONTAINS, "text")
        assertTrue(contains.matches("Save draft now"))
        assertTrue(contains.matches("DRAFT"))
        assertFalse(contains.matches("Publish"))
        assertFalse(contains.matches(null))

        // Regex: case-insensitive + DOT_MATCHES_ALL crosses line breaks.
        val regex = FieldMatcher("apply.*now", MatchMode.REGEX, "label")
        assertTrue(regex.matches("APPLY\nNOW"))
        assertTrue(regex.matches("Prefix apply later\nnow suffix"))
        assertFalse(regex.matches("Cancel"))
        assertFalse(regex.matches(null))

        // Invalid regex throws INVALID_SELECTOR naming the field.
        val invalidEx = expectInvalidSelector {
            FieldMatcher("[unclosed", MatchMode.REGEX, "label")
        }
        assertTrue(invalidEx.message.orEmpty().contains("label=\"[unclosed\""))
        assertTrue(invalidEx.message.orEmpty().contains("not a valid regular expression"))
    }

    @Test
    fun `FieldMatcher matchesClassName matches both full and short Android widget class names`() {
        // Exact short class name matches the last segment without matching superstrings.
        val exactShort = FieldMatcher("Button", MatchMode.EXACT, "element_type")
        assertTrue(exactShort.matchesClassName("android.widget.Button"))
        assertTrue(exactShort.matchesClassName("com.example.ui.button"))
        assertTrue(exactShort.matchesClassName("Button"))
        assertFalse(exactShort.matchesClassName("android.widget.ImageButton"))
        assertFalse(exactShort.matchesClassName("android.widget."))
        assertFalse(exactShort.matchesClassName(null))

        // Exact fully-qualified class name requires exact package + class match.
        val exactFull = FieldMatcher("android.widget.Button", MatchMode.EXACT, "element_type")
        assertTrue(exactFull.matchesClassName("android.widget.Button"))
        assertFalse(exactFull.matchesClassName("com.example.ui.Button"))
        assertFalse(exactFull.matchesClassName("Button"))

        // Anchored regex matches short class name as well as full class name.
        val regexAnchoredShort = FieldMatcher("^FrameLayout$", MatchMode.REGEX, "element_type")
        assertTrue(regexAnchoredShort.matchesClassName("android.widget.FrameLayout"))
        assertFalse(regexAnchoredShort.matchesClassName("androidx.core.CustomFrameLayout"))

        val regexFullPkg = FieldMatcher("^android\\.widget\\.", MatchMode.REGEX, "element_type")
        assertTrue(regexFullPkg.matchesClassName("android.widget.FrameLayout"))
        assertFalse(regexFullPkg.matchesClassName("com.example.FrameLayout"))

        // Contains and blank wildcard remain consistent.
        val contains = FieldMatcher("Frame", MatchMode.CONTAINS, "element_type")
        assertTrue(contains.matchesClassName("android.widget.FrameLayout"))
        assertFalse(contains.matchesClassName("android.widget.Button"))

        val wildcard = FieldMatcher(null, MatchMode.EXACT, "element_type")
        assertTrue(wildcard.matchesClassName(null))
        assertTrue(wildcard.matchesClassName("android.widget.Button"))
    }

    @Test
    fun `ElementSelector describe and describeWithoutAnchor format selector fields consistently`() {
        assertEquals("an empty selector", ElementSelector().describe())
        assertEquals("an empty selector", ElementSelector().describeWithoutAnchor())

        val full = ElementSelector(
            id = "btn_save",
            text = "Save",
            label = "Save document",
            elementType = "Button",
            anchorText = "Draft",
            matchMode = MatchMode.EXACT,
        )
        assertEquals(
            """id="btn_save" + text="Save" + label="Save document" + element_type="Button" + anchor_text="Draft" + mode=exact""",
            full.describe(),
        )
        assertEquals(
            """id="btn_save" + text="Save" + label="Save document" + element_type="Button" + mode=exact""",
            full.describeWithoutAnchor(),
        )

        val blankAnchor = ElementSelector(text = "OK", anchorText = "   ", matchMode = MatchMode.REGEX)
        assertEquals("""text="OK" + mode=regex""", blankAnchor.describe())
    }

    @Test
    fun `normalize, levenshtein, dice, and similarity compute fuzzy caption scores`() {
        assertEquals("helloworld", AccessibilityActions.normalize("  Hello \t World \n "))

        // Levenshtein edit distance.
        assertEquals(0, AccessibilityActions.levenshtein("save", "save"))
        assertEquals(4, AccessibilityActions.levenshtein("", "save"))
        assertEquals(3, AccessibilityActions.levenshtein("kitten", "sitting"))
        assertEquals(1, AccessibilityActions.levenshtein("账号安全", "账号安防"))
        assertEquals(2, AccessibilityActions.levenshtein("账号安全", "账户安装"))

        // Sorensen-Dice over character bigrams.
        assertEquals(1.0, AccessibilityActions.dice("a", "a"), 1e-9)
        assertEquals(0.0, AccessibilityActions.dice("a", "b"), 1e-9)
        assertEquals(0.0, AccessibilityActions.dice("a", "ab"), 1e-9)
        assertEquals(1.0, AccessibilityActions.dice("night", "night"), 1e-9)
        assertEquals(0.0, AccessibilityActions.dice("abc", "xyz"), 1e-9)
        // "night" -> {ni, ig, gh, ht}, "nacht" -> {na, ac, ch, ht} => 1 shared / 4 avg = 0.25.
        assertEquals(0.25, AccessibilityActions.dice("night", "nacht"), 1e-9)
        // Duplicate bigrams respect multiset counts: "aaaa" (3x "aa") vs "aa" (1x "aa") => 2*1/(3+1)=0.5.
        assertEquals(0.5, AccessibilityActions.dice("aaaa", "aa"), 1e-9)

        // Combined similarity: max(normalized edit similarity, bigram Dice).
        assertEquals(1.0, AccessibilityActions.similarity("", ""), 1e-9)
        assertEquals(1.0, AccessibilityActions.similarity("settings", "settings"), 1e-9)
        assertEquals(0.0, AccessibilityActions.similarity("abc", "xyz"), 1e-9)

        // Long string differing by an appended word stays high via shared bigrams.
        val a = AccessibilityActions.normalize("Continue with Google Account")
        val b = AccessibilityActions.normalize("Continue with Google")
        val score = AccessibilityActions.similarity(a, b)
        assertTrue("Expected high similarity for shared prefix caption, got $score", score >= 0.75)

        // Short typo stays above the 0.45 suggestion threshold.
        val typo = AccessibilityActions.similarity(
            AccessibilityActions.normalize("Action Itm 1"),
            AccessibilityActions.normalize("Action Item 1"),
        )
        assertTrue("Expected typo similarity >= 0.45, got $typo", typo >= 0.45)
    }

    private data class FakeMatch(
        val tag: String,
        val windowId: Int?,
        val className: String?,
        val text: String?,
        val label: String?,
        val resourceId: String?,
        val bounds: BoundsBox,
    ) {
        fun key(): GhostNodeKey? = GhostNodeKey.from(
            windowId = windowId,
            className = className,
            text = text,
            label = label,
            resourceId = resourceId,
            left = bounds.left,
            top = bounds.top,
            right = bounds.right,
            bottom = bounds.bottom,
        )

        fun describe(): String =
            "class=${className ?: "android.view.View"} text=\"${text.orEmpty()}\" bounds=[${bounds.left},${bounds.top}][${bounds.right},${bounds.bottom}]"
    }

    @Test
    fun `deduplicateByGhostKey collapses only identical-window identical-type identical-semantics exact-bounds ghosts`() {
        val exact = BoundsBox(100, 500, 980, 620)
        val otherPos = BoundsBox(100, 700, 980, 820)
        val empty = BoundsBox(0, 0, 0, 0)

        val primary = FakeMatch("primary", 1, "android.widget.TextView", "登录", "Login", "com.app:id/login", exact)
        val ghostExact = FakeMatch("ghostExact", 1, "android.widget.TextView", " 登录 ", "Login", "com.app:id/login", exact)
        val distinctBounds = FakeMatch("distinctBounds", 1, "android.widget.TextView", "登录", "Login", "com.app:id/login", otherPos)
        val differentWindow = FakeMatch("differentWindow", 2, "android.widget.TextView", "登录", "Login", "com.app:id/login", exact)
        val differentClass = FakeMatch("differentClass", 1, "android.widget.Button", "登录", "Login", "com.app:id/login", exact)
        val differentText = FakeMatch("differentText", 1, "android.widget.TextView", "注册", "Login", "com.app:id/login", exact)
        val differentLabel = FakeMatch("differentLabel", 1, "android.widget.TextView", "登录", "Sign in", "com.app:id/login", exact)
        val differentId = FakeMatch("differentId", 1, "android.widget.TextView", "登录", "Login", "com.app:id/other", exact)
        val offscreen1 = FakeMatch("offscreen1", 1, "android.widget.TextView", "登录", "Login", "com.app:id/login", empty)
        val offscreen2 = FakeMatch("offscreen2", 1, "android.widget.TextView", "登录", "Login", "com.app:id/login", empty)

        val disposed = mutableListOf<String>()
        val deduped = deduplicateByGhostKey(
            items = listOf(
                primary,
                ghostExact,
                distinctBounds,
                differentWindow,
                differentClass,
                differentText,
                differentLabel,
                differentId,
                offscreen1,
                offscreen2,
            ),
            keyOf = FakeMatch::key,
            dispose = { disposed += it.tag },
        )

        assertEquals(
            listOf(
                "primary",
                "distinctBounds",
                "differentWindow",
                "differentClass",
                "differentText",
                "differentLabel",
                "differentId",
                "offscreen1",
                "offscreen2",
            ),
            deduped.map { it.tag },
        )
        assertEquals(listOf("ghostExact"), disposed)
    }

    @Test
    fun `pickMatch defaults ambiguous matches to index 0 with warning while keeping explicit index clean`() {
        val selector = ElementSelector(text = "进入")
        val first = FakeMatch("m0", 1, "android.widget.Button", "进入", null, null, BoundsBox(800, 300, 1020, 420))
        val second = FakeMatch("m1", 1, "android.widget.Button", "进入", null, null, BoundsBox(800, 620, 1020, 740))
        val third = FakeMatch("m2", 1, "android.widget.Button", "进入", null, null, BoundsBox(800, 940, 1020, 1060))

        // 1. After dedup reduces ghost duplicates to 1, no warning is emitted.
        val ghost = first.copy(tag = "ghost")
        val dedupedSingle = deduplicateByGhostKey(listOf(first, ghost), FakeMatch::key)
        val singleRes = AccessibilityActions.pickMatch(dedupedSingle, selector, FakeMatch::describe)
        assertTrue(singleRes is SelectorPickResult.Selected)
        val singleSelected = singleRes as SelectorPickResult.Selected
        assertEquals(first, singleSelected.match)
        assertNull(singleSelected.warning)

        // 2. Real multi-match without explicit index picks index 0, disposes rest, and emits single-line warning.
        val disposedAmbiguous = mutableListOf<String>()
        val ambiguousRes = AccessibilityActions.pickMatch(
            matches = listOf(first, second, third),
            selector = selector,
            describeMatch = FakeMatch::describe,
            dispose = { disposedAmbiguous += it.tag },
        )
        assertTrue(ambiguousRes is SelectorPickResult.Selected)
        val ambiguousSelected = ambiguousRes as SelectorPickResult.Selected
        assertEquals(first, ambiguousSelected.match)
        assertEquals(listOf("m1", "m2"), disposedAmbiguous)
        val warning = ambiguousSelected.warning
        assertNotNull(warning)
        assertFalse("Warning should remain single-line for timeline formatting", warning!!.contains("\n"))
        assertTrue(warning.startsWith("ambiguous: matched 3 elements for text=\"进入\""))
        assertTrue(warning.contains("[0] class=android.widget.Button text=\"进入\" bounds=[800,300][1020,420]"))
        assertTrue(warning.contains("acted on matchIndex=0 by default"))
        assertTrue(warning.contains("Narrow selector or specify matchIndex"))

        // 3. Explicit index in range picks requested element with no warning and disposes others.
        val disposedIndexed = mutableListOf<String>()
        val indexedRes = AccessibilityActions.pickMatch(
            matches = listOf(first, second, third),
            selector = ElementSelector(text = "进入", index = 2),
            describeMatch = FakeMatch::describe,
            dispose = { disposedIndexed += it.tag },
        )
        assertTrue(indexedRes is SelectorPickResult.Selected)
        val indexedSelected = indexedRes as SelectorPickResult.Selected
        assertEquals(third, indexedSelected.match)
        assertNull(indexedSelected.warning)
        assertEquals(listOf("m0", "m1"), disposedIndexed)

        // 4. Explicit index out of range disposes all matches and requests retry.
        val disposedOutOfRange = mutableListOf<String>()
        val outOfRangeRes = AccessibilityActions.pickMatch(
            matches = listOf(first, second),
            selector = ElementSelector(text = "进入", index = 3),
            describeMatch = FakeMatch::describe,
            dispose = { disposedOutOfRange += it.tag },
        )
        assertEquals(SelectorPickResult.Retryable(matchCount = 2), outOfRangeRes)
        assertEquals(listOf("m0", "m1"), disposedOutOfRange)
    }

    @Test
    fun `awaitSelected retries empty and out-of-range until timeout, and returns index 0 warning when ambiguous`() {
        runBlocking {
            val m0 = FakeMatch("m0", 1, "android.widget.Button", "进入", null, null, BoundsBox(800, 300, 1020, 420))
            val m1 = FakeMatch("m1", 1, "android.widget.Button", "进入", null, null, BoundsBox(800, 620, 1020, 740))

            // 1. Poll 1 empty -> poll 2 returns 2 distinct matches -> picks m0 with warning.
            var clock1 = 0L
            val polls = ArrayDeque<List<FakeMatch>>(listOf(emptyList(), listOf(m0, m1)))
            val disposed1 = mutableListOf<String>()
            val selected = AccessibilityActions.awaitSelected(
                selector = ElementSelector(text = "进入"),
                timeoutMs = 500L,
                pollIntervalMs = 100L,
                nowMs = { clock1 },
                sleepMs = { clock1 += it },
                find = { (polls.removeFirstOrNull() ?: emptyList()) to null },
                describeMatch = FakeMatch::describe,
                dispose = { disposed1 += it.tag },
                buildNotFound = { _, _ -> "not found" },
            )
            assertEquals(m0, selected.match)
            assertNotNull(selected.warning)
            assertTrue(selected.warning!!.contains("matched 2 elements"))
            assertEquals(listOf("m1"), disposed1)
            assertEquals(100L, clock1)

            // 2. Zero matches until timeout -> ELEMENT_NOT_FOUND.
            var clock2 = 0L
            try {
                AccessibilityActions.awaitSelected<FakeMatch>(
                    selector = ElementSelector(text = "不存在"),
                    timeoutMs = 200L,
                    pollIntervalMs = 100L,
                    nowMs = { clock2 },
                    sleepMs = { clock2 += it },
                    find = { emptyList<FakeMatch>() to null },
                    describeMatch = FakeMatch::describe,
                    buildNotFound = { timeout, _ -> "No element matches text=\"不存在\" within ${timeout}ms." },
                )
                fail("Expected ELEMENT_NOT_FOUND")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.ELEMENT_NOT_FOUND, ex.code)
                assertEquals("No element matches text=\"不存在\" within 200ms.", ex.message)
            }

            // 3. Explicit index out of bounds until timeout -> ELEMENT_INDEX_OUT_OF_RANGE.
            var clock3 = 0L
            try {
                AccessibilityActions.awaitSelected(
                    selector = ElementSelector(text = "进入", index = 5),
                    timeoutMs = 200L,
                    pollIntervalMs = 100L,
                    nowMs = { clock3 },
                    sleepMs = { clock3 += it },
                    find = { listOf(m0, m1) to null },
                    describeMatch = FakeMatch::describe,
                    buildNotFound = { _, _ -> "unreachable" },
                )
                fail("Expected ELEMENT_INDEX_OUT_OF_RANGE")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.ELEMENT_INDEX_OUT_OF_RANGE, ex.code)
                assertTrue(ex.message.orEmpty().contains("index 5 is not available: 2 element(s) match"))
            }
        }
    }

    @Test
    fun `awaitSelected defaults to 0ms with zero retries and clamps explicit timeouts to 500ms`() {
        runBlocking {
            val m0 = FakeMatch("m0", 1, "android.widget.Button", "进入", null, null, BoundsBox(800, 300, 1020, 420))

            // 1. Default timeoutMs (0ms) on missing element: single probe, zero sleeps.
            var findCalls1 = 0
            var sleepCalls1 = 0
            var seenTimeout1: Long? = null
            try {
                AccessibilityActions.awaitSelected<FakeMatch>(
                    selector = ElementSelector(text = "不存在"),
                    pollIntervalMs = 100L,
                    nowMs = { 1000L },
                    sleepMs = { sleepCalls1 += 1 },
                    find = {
                        findCalls1 += 1
                        emptyList<FakeMatch>() to null
                    },
                    describeMatch = FakeMatch::describe,
                    buildNotFound = { timeout, _ ->
                        seenTimeout1 = timeout
                        "No element matches text=\"不存在\"."
                    },
                )
                fail("Expected ELEMENT_NOT_FOUND")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.ELEMENT_NOT_FOUND, ex.code)
                assertEquals(0L, seenTimeout1)
                assertEquals(1, findCalls1)
                assertEquals(0, sleepCalls1)
            }

            // 2. Default timeoutMs (0ms) on index out of range: single probe, zero sleeps, no "after 0ms".
            var findCalls2 = 0
            var sleepCalls2 = 0
            try {
                AccessibilityActions.awaitSelected(
                    selector = ElementSelector(text = "进入", index = 3),
                    pollIntervalMs = 100L,
                    nowMs = { 1000L },
                    sleepMs = { sleepCalls2 += 1 },
                    find = {
                        findCalls2 += 1
                        listOf(m0) to null
                    },
                    describeMatch = FakeMatch::describe,
                    buildNotFound = { _, _ -> "unreachable" },
                )
                fail("Expected ELEMENT_INDEX_OUT_OF_RANGE")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.ELEMENT_INDEX_OUT_OF_RANGE, ex.code)
                assertEquals(1, findCalls2)
                assertEquals(0, sleepCalls2)
                assertFalse(ex.message.orEmpty().contains("after 0ms"))
                assertTrue(ex.message.orEmpty().contains("index 3 is not available: 1 element(s) match"))
            }

            // 3. Explicit timeout above 500ms is clamped to 500ms.
            var clock3 = 0L
            var findCalls3 = 0
            var seenTimeout3: Long? = null
            try {
                AccessibilityActions.awaitSelected<FakeMatch>(
                    selector = ElementSelector(text = "慢元素"),
                    timeoutMs = 3000L,
                    pollIntervalMs = 100L,
                    nowMs = { clock3 },
                    sleepMs = { clock3 += it },
                    find = {
                        findCalls3 += 1
                        emptyList<FakeMatch>() to null
                    },
                    describeMatch = FakeMatch::describe,
                    buildNotFound = { timeout, _ ->
                        seenTimeout3 = timeout
                        "not found within ${timeout}ms"
                    },
                )
                fail("Expected ELEMENT_NOT_FOUND")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.ELEMENT_NOT_FOUND, ex.code)
                assertEquals(500L, seenTimeout3)
                assertEquals(500L, clock3)
                assertEquals(6, findCalls3)
            }
        }
    }

    @Test
    fun `isRelevantUpperWindowCandidate enforces target window layer even for IME windows`() {
        // IME at layer 30 above app target at layer 10 -> relevant candidate.
        assertTrue(
            AccessibilityActions.isRelevantUpperWindowCandidate(
                targetWindowId = 1,
                targetWindowLayer = 10,
                windowId = 2,
                windowLayer = 30,
                isAccessibilityOverlay = false,
                isSystemWindow = false,
                isFocusedOrActive = false,
                intersectsTarget = true,
            ),
        )
        // IME at layer 30 BELOW dialog/system overlay at layer 40 -> NOT a relevant candidate.
        assertFalse(
            AccessibilityActions.isRelevantUpperWindowCandidate(
                targetWindowId = 3,
                targetWindowLayer = 40,
                windowId = 2,
                windowLayer = 30,
                isAccessibilityOverlay = false,
                isSystemWindow = false,
                isFocusedOrActive = false,
                intersectsTarget = true,
            ),
        )
        // Unknown target window layer -> NOT a relevant candidate.
        assertFalse(
            AccessibilityActions.isRelevantUpperWindowCandidate(
                targetWindowId = 3,
                targetWindowLayer = null,
                windowId = 2,
                windowLayer = 30,
                isAccessibilityOverlay = false,
                isSystemWindow = false,
                isFocusedOrActive = false,
                intersectsTarget = true,
            ),
        )
    }

    @Test
    fun `buildAmbiguousWarning caps preview items at 4 and appends remaining count`() {
        val warning = AccessibilityActions.buildAmbiguousWarning(
            selector = ElementSelector(text = "Item"),
            totalMatches = 6,
            sampleDescriptions = (0 until 6).map { "class=TextView text=\"Item\" bounds=[0,${it * 100}][200,${it * 100 + 80}]" },
        )
        assertTrue(warning.contains("matched 6 elements for text=\"Item\""))
        assertTrue(warning.contains("[3]"))
        assertFalse(warning.contains("[4]"))
        assertTrue(warning.contains("; +2 more)"))
    }

    @Test
    fun `hasMatchableGeometry enforces visible bounds when visibleOnly is true and raw bounds otherwise`() {
        val visible = BoundsBox(10, 20, 200, 100)
        val offscreenRaw = BoundsBox(10, 2500, 200, 2600)
        val empty = BoundsBox(0, 0, 0, 0)

        // Visible node (both clipped and raw non-empty): matchable in both modes.
        assertTrue(hasMatchableGeometry(bounds = visible, rawBounds = visible, visibleOnly = true))
        assertTrue(hasMatchableGeometry(bounds = visible, rawBounds = visible, visibleOnly = false))

        // Clipped off-screen node (empty clipped bounds, non-empty raw bounds): excluded only when visibleOnly=true.
        assertFalse(hasMatchableGeometry(bounds = empty, rawBounds = offscreenRaw, visibleOnly = true))
        assertTrue(hasMatchableGeometry(bounds = empty, rawBounds = offscreenRaw, visibleOnly = false))

        // Unmeasured 0x0 node (both clipped and raw empty): excluded in both modes.
        assertFalse(hasMatchableGeometry(bounds = empty, rawBounds = empty, visibleOnly = true))
        assertFalse(hasMatchableGeometry(bounds = empty, rawBounds = empty, visibleOnly = false))
    }

    @Test
    fun `awaitSelected retries past off-screen candidates until a visible match appears`() = runBlocking {
        val offscreen = FakeMatch("offscreen", 1, "android.widget.Button", "Submit", null, null, BoundsBox(0, 0, 0, 0))
        val visible = FakeMatch("visible", 1, "android.widget.Button", "Submit", null, null, BoundsBox(100, 800, 400, 900))
        val offscreenRaw = BoundsBox(100, 2500, 400, 2600)

        var clock = 0L
        val snapshots = ArrayDeque(
            listOf(
                listOf(offscreen to offscreenRaw),
                listOf(offscreen to offscreenRaw, visible to visible.bounds),
            ),
        )
        val selected = AccessibilityActions.awaitSelected(
            selector = ElementSelector(text = "Submit"),
            timeoutMs = 300L,
            pollIntervalMs = 100L,
            nowMs = { clock },
            sleepMs = { clock += it },
            find = {
                val rawCandidates = snapshots.removeFirstOrNull().orEmpty()
                val visibleMatches = rawCandidates
                    .filter { (match, raw) -> hasMatchableGeometry(match.bounds, raw, visibleOnly = true) }
                    .map { it.first }
                visibleMatches to null
            },
            describeMatch = FakeMatch::describe,
            buildNotFound = { _, _ -> "not found" },
        )
        assertEquals(visible, selected.match)
        assertNull(selected.warning)
        assertEquals(100L, clock)
    }

    @Test
    fun `resolveNodeText prioritizes rangeInfo current and aligns with FieldMatcher`() {
        assertEquals("50.0", TreeDumper.resolveNodeText(rawText = "Volume", rangeCurrent = 50f))
        assertEquals("50.0", TreeDumper.resolveNodeText(rawText = null, rangeCurrent = 50f))
        assertEquals("0.0", TreeDumper.resolveNodeText(rawText = "", rangeCurrent = 0f))
        assertEquals("Save", TreeDumper.resolveNodeText(rawText = "Save", rangeCurrent = null))
        assertNull(TreeDumper.resolveNodeText(rawText = "", rangeCurrent = null))
        assertNull(TreeDumper.resolveNodeText(rawText = null, rangeCurrent = null))

        val sliderText = TreeDumper.resolveNodeText(rawText = null, rangeCurrent = 50f)
        assertTrue(FieldMatcher("50.0", MatchMode.EXACT, "text").matches(sliderText))
        assertTrue(FieldMatcher("50", MatchMode.CONTAINS, "text").matches(sliderText))
        assertTrue(FieldMatcher("^50\\.0$", MatchMode.REGEX, "text").matches(sliderText))

        // Empty rawText resolves to null so regex "^$" does not falsely match an empty text node.
        val emptyText = TreeDumper.resolveNodeText(rawText = "", rangeCurrent = null)
        assertFalse(FieldMatcher("^$", MatchMode.REGEX, "text").matches(emptyText))
    }

    @Test
    fun `GhostNodeKey requires at least one non-empty semantic attribute and preserves overlapping anonymous nodes`() {
        val exact = BoundsBox(100, 500, 200, 600)
        assertNull(
            GhostNodeKey.from(
                windowId = 1,
                className = "android.widget.ImageView",
                text = null,
                label = null,
                resourceId = null,
                left = exact.left,
                top = exact.top,
                right = exact.right,
                bottom = exact.bottom,
            ),
        )
        assertNull(
            GhostNodeKey.from(
                windowId = 1,
                className = "android.view.View",
                text = "   ",
                label = "\t",
                resourceId = "",
                left = exact.left,
                top = exact.top,
                right = exact.right,
                bottom = exact.bottom,
            ),
        )

        val anon1 = FakeMatch("anon1", 1, "android.widget.ImageView", null, null, null, exact)
        val anon2 = FakeMatch("anon2", 1, "android.widget.ImageView", "  ", "", null, exact)
        val disposed = mutableListOf<String>()
        val deduped = deduplicateByGhostKey(
            items = listOf(anon1, anon2),
            keyOf = FakeMatch::key,
            dispose = { disposed += it.tag },
        )
        assertEquals(listOf("anon1", "anon2"), deduped.map { it.tag })
        assertTrue(disposed.isEmpty())
    }
}
