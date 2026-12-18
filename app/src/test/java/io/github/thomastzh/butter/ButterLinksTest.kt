package io.github.thomastzh.butter

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ButterLinksTest {

    @Test
    fun redditAndSubdomainsStayInApp() {
        assertTrue(ButterLinks.isInAppNavigation("https://www.reddit.com/"))
        assertTrue(ButterLinks.isInAppNavigation("https://www.reddit.com/r/android/"))
        assertTrue(ButterLinks.isInAppNavigation("https://reddit.com/r/android"))
        assertTrue(ButterLinks.isInAppNavigation("https://old.reddit.com/r/android"))
        assertTrue(ButterLinks.isInAppNavigation("https://np.reddit.com/"))
        assertTrue(ButterLinks.isInAppNavigation("http://m.reddit.com/"))
        assertTrue(ButterLinks.isInAppNavigation("https://WWW.REDDIT.COM/"))
        assertTrue(ButterLinks.isInAppNavigation("https://www.reddit.com:443/r/android"))
        // Share/short domains resolve to reddit.com; opening them in the browser
        // would lose the in-app reading context.
        assertTrue(ButterLinks.isInAppNavigation("https://redd.it/abc123"))
        assertTrue(ButterLinks.isInAppNavigation("https://www.redd.it/abc123"))
        assertTrue(ButterLinks.isInAppNavigation("https://reddit.app.link/abc123"))
        assertTrue(ButterLinks.isInAppNavigation("https://WWW.REDDIT.APP.LINK/abc"))
    }

    @Test
    fun otherHostsGoToTheBrowser() {
        assertFalse(ButterLinks.isInAppNavigation("https://example.com/"))
        assertFalse(ButterLinks.isInAppNavigation("https://www.reddit.com.evil.com/"))
        assertFalse(ButterLinks.isInAppNavigation("https://notreddit.com/"))
        assertFalse(ButterLinks.isInAppNavigation("https://redd.it.evil.com/abc123"))
        assertFalse(ButterLinks.isInAppNavigation("https://notredd.it/abc123"))
        assertFalse(ButterLinks.isInAppNavigation("https://reddit.app.link.evil.com/x"))
        assertFalse(ButterLinks.isInAppNavigation("mailto:someone@example.com"))
        assertFalse(ButterLinks.isInAppNavigation("tel:+123456"))
        assertFalse(ButterLinks.isInAppNavigation("javascript:alert(1)"))
        assertFalse(ButterLinks.isInAppNavigation("intent://scan/#Intent;scheme=zxing;end"))
    }

    @Test
    fun engineInternalDocumentsStayInApp() {
        assertTrue(ButterLinks.isInAppNavigation("about:blank"))
        assertTrue(ButterLinks.isInAppNavigation("about:reader?url=https%3A%2F%2Fexample.com"))
        assertTrue(ButterLinks.isInAppNavigation("data:text/html,<p>hi</p>"))
        assertTrue(ButterLinks.isInAppNavigation("blob:https://www.reddit.com/1234"))
    }

    @Test
    fun malformedUrisAreNotTreatedAsReddit() {
        assertFalse(ButterLinks.isInAppNavigation("https://exa mple.com/"))
        assertFalse(ButterLinks.isInAppNavigation(""))
    }

    @Test
    fun homeUrlSpellings() {
        assertTrue(ButterLinks.isHomeUrl("https://www.reddit.com/"))
        assertTrue(ButterLinks.isHomeUrl("https://reddit.com"))
        assertTrue(ButterLinks.isHomeUrl("https://www.reddit.com/?feed=home#top"))
        assertFalse(ButterLinks.isHomeUrl("https://www.reddit.com/r/android/"))
        assertFalse(ButterLinks.isHomeUrl("https://www.reddit.com/comments/abc"))
        assertFalse(ButterLinks.isHomeUrl(null))
    }

    @Test
    fun webUriDetection() {
        assertTrue(ButterLinks.isWebUri("https://example.com"))
        assertTrue(ButterLinks.isWebUri("http://example.com"))
        assertFalse(ButterLinks.isWebUri("mailto:someone@example.com"))
        assertFalse(ButterLinks.isWebUri("about:blank"))
        assertFalse(ButterLinks.isWebUri("not a uri"))
    }

    @Test
    fun redditHostMatching() {
        assertTrue(ButterLinks.isRedditHost("reddit.com"))
        assertTrue(ButterLinks.isRedditHost("www.reddit.com"))
        assertTrue(ButterLinks.isRedditHost("OLD.REDDIT.COM"))
        assertFalse(ButterLinks.isRedditHost("reddit.com.evil.com"))
        assertFalse(ButterLinks.isRedditHost("notreddit.com"))
        assertFalse(ButterLinks.isRedditHost("redd.it"))
        assertFalse(ButterLinks.isRedditHost("reddit.app.link"))
        assertFalse(ButterLinks.isRedditHost(null))
        assertTrue(ButterLinks.isRedditNavigationHost("redd.it"))
        assertTrue(ButterLinks.isRedditNavigationHost("reddit.app.link"))
        assertTrue(ButterLinks.isRedditNavigationHost("www.reddit.com"))
        assertFalse(ButterLinks.isRedditNavigationHost("redd.it.evil.com"))
    }
}
