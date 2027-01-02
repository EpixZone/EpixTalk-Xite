(function() {
// Variable namings:
// comment_uri: #{comment_id}_#{topic_id}_#{topic_user_id}
// topic_uri: #{topic_id}_#{topic_user_id}

var EpixFrame = window.EpixFrame;

class EpixTalk extends EpixFrame {
  constructor() {
    super();
    this.MIN_VERSION = "0.0.2";
    this.forum_views = {};
  }

  init() {
    this.log("inited!");
    this.site_info = null;  // Last site info response
    this.server_info = null;  // Last server info response
    this.site_address = null;  // Site address
    // Keep the empty list informative until topics arrive. The node has
    // no final user-content event, so settle after a quiet interval.
    this.sync_timer = null;
    this.waitForTopics(90000);
    window.addEventListener("pagehide", event => {
      if (!event.persisted) this.stopForumViews();
    });

    // Autoexpand
    var textareas = $("textarea");
    for (var i = 0; i < textareas.length; i++) {
      this.autoExpand($(textareas[i]));
    }

    // Horizontal-scroll hint for the toolbar groups (phone widths)
    $(".radio-group").on("scroll", () => this.updateScrollHints());
    $(window).on("resize", () => this.updateScrollHints());
    // Tapping an end cap advances the strip in that direction (clicks on
    // the cap pseudo-elements target the wrap itself, never a chip
    // underneath; the side is told apart by the tap position)
    $(".radio-group-wrap").on("click", function(e) {
      if (e.target !== this) return;
      var group = $(".radio-group", this)[0];
      var step = Math.round(group.clientWidth * 0.7);
      var rect = this.getBoundingClientRect();
      if ($(this).hasClass("has-prev") && e.clientX - rect.left < 40) {
        group.scrollBy({ left: -step, behavior: "smooth" });
        return false;
      }
      if ($(this).hasClass("has-more")) {
        group.scrollBy({ left: step, behavior: "smooth" });
        return false;
      }
    });

    // Markdown help (editbar)
    $(".editbar .icon-help").on("click", () => {
      $(".editbar .markdown-help").css("display", "block");
      $(".editbar .markdown-help").toggleClassLater("visible", 10);
      $(".editbar .icon-help").toggleClass("active");
      return false;
    });

    // Markdown help (new topic form)
    $(".topic-new-help, .topic-new-help-label").on("click", (e) => {
      e.preventDefault();
      var help = $(".topic-new-markdown-help");
      var btn = $(".topic-new-help");
      if (help.is(":visible")) {
        help.removeClass("visible");
        btn.removeClass("active");
        setTimeout(() => help.css("display", "none"), 300);
      } else {
        var offset = btn.offset();
        help.css({ display: "block", top: offset.top + btn.outerHeight() + 6, left: offset.left });
        setTimeout(() => help.addClass("visible"), 10);
        btn.addClass("active");
      }
      return false;
    });

    // Markdown help close button
    $(".topic-new-markdown-close").on("click", (e) => {
      e.preventDefault();
      var help = $(".topic-new-markdown-help");
      help.removeClass("visible");
      $(".topic-new-help").removeClass("active");
      setTimeout(() => help.css("display", "none"), 300);
      return false;
    });
  }

  // Show the "more options" end cap on toolbar groups whose segments extend
  // past the right edge (phones); hide it once scrolled to the end. The cap
  // lives on the wrap, outside the scroll container, so toggling it never
  // reflows the strip mid-scroll.
  updateScrollHints() {
    $(".radio-group").each(function() {
      var wrap = $(this).closest(".radio-group-wrap");
      wrap.toggleClass("has-more", this.scrollWidth - this.clientWidth - this.scrollLeft > 2);
      wrap.toggleClass("has-prev", this.scrollLeft > 2);
    });
  }

  setLoadingProgress(percent, label) {
    var bar = document.getElementById("loading-bar-fill");
    var step = document.getElementById("loading-step");
    if (bar) bar.style.width = percent + "%";
    if (step) step.textContent = label;
  }

  hideLoading() {
    var overlay = document.getElementById("loading-overlay");
    if (overlay) {
      overlay.classList.add("fade-out");
      setTimeout(function() {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      }, 500);
    }
  }

  // Wrapper websocket connection ready
  onOpenWebsocket() {
    this.cmd("wrapperSetViewport", "width=device-width, initial-scale=1");

    this.setLoadingProgress(10, "Fetching server info...");
    this.cmd("serverInfo", {}, (ret) => { // Get server info
      this.server_info = ret;
      this.checkVersion(ret.version);
      this.setLoadingProgress(25, "Loading language...");
      var afterLang = () => {
        translateDOM();
        this.setLoadingProgress(40, "Loading site info...");
        this.cmd("siteInfo", {}, (site) => {
          this.site_address = site.address;
          this.setSiteinfo(site);
          if (!this.tipping_initialized) {
            Tipping.init();
            this.tipping_initialized = true;
          }
          // Load the three independent inputs together. Personal votes can
          // arrive after the first render, moderation must be ready first.
          this.setLoadingProgress(65, "Loading forum settings and moderation...");
          var remaining = 3;
          var ready = () => {
            if (--remaining !== 0) return;
            User.updateRole();
            this.updateAdminLink();
            this.setLoadingProgress(100, "Ready!");
            // The wrapper sends another open after reconnect. Re-running
            // the route would attach a second set of submit handlers.
            if (this.routed && $("body").is(".page-main, .page-topics, .page-topic")) {
              TopicList.updatePins();
              this.redrawForum();
            } else {
              this.routeUrl(window.location.search.substring(1));
              this.routed = true;
            }
            this.hideLoading();
          };
          Moderation.loadAdminSettings(ready);
          this.loadInitialReports(ready);
          UserPrefs.load(ready);
        });
      };
      if (ret.language) {
        loadLanguage(ret.language, afterLang);
      } else {
        afterLang();
      }
    });
  }

  loadInitialReports(ready, attempt = 0) {
    Moderation.loadReports((ok, timedOut) => {
      if (ok) return ready();
      if (!timedOut && attempt < 2) {
        this.setLoadingProgress(65, "Waiting for moderation data...");
        setTimeout(() => this.loadInitialReports(ready, attempt + 1), 1500);
        return;
      }
      this.setLoadingProgress(65, "Could not load moderation data. ");
      $('<button type="button">Retry</button>').appendTo("#loading-step").one("click", () => {
        this.setLoadingProgress(65, "Loading moderation data...");
        this.loadInitialReports(ready);
      });
    });
  }

  // All page content loaded
  onPageLoaded() {
    if (!$("body").hasClass("loaded")) {
      $("body").addClass("loaded"); // Back/forward button keep position support
      Page.cmd("wrapperInnerLoaded");
    }
  }

  routeUrl(url) {
    this.log("Routing url:", url);
    this.stopForumViews();
    $("body").removeClass("page-main page-topics page-topic page-user page-admin");
    $(".topic-full").removeAttr("id");
    var match;
    if (match = url.match(/Topic:([0-9]+)_([0-9a-zA-Z.]+)/)) { // Topic
      $("body").addClass("page-topic");
      // A deep link to one comment: `?Topic:<uri>&comment=<id>_<user>`. The
      // wrapper forwards the query string but never the fragment, so an
      // off-site link (the newsfeed) cannot use a `#comment_...` anchor.
      var focus_match = url.match(/[?&]comment=([0-9]+_[0-9a-zA-Z.]+)/);
      if (!focus_match) {
        focus_match = window.location.hash.match(/^#comment_([0-9]+_[0-9a-zA-Z.]+)/);
      }
      TopicShow.actionShow(parseInt(match[1]), Text.toEpixAddress(match[2]), focus_match ? focus_match[1] : null);
    } else if (match = url.match(/Topics:([0-9]+)_([0-9a-zA-Z.]+)/)) { // Sub-topics
      $("body").addClass("page-topics");
      TopicList.actionList(parseInt(match[1]), Text.toEpixAddress(match[2]));
    } else if (match = url.match(/User:([0-9a-zA-Z.]+)/)) {
      $("body").addClass("page-user");
      UserProfile.actionShow(Text.toEpixAddress(match[1]));
    } else if (url.match(/Admin/)) { // Admin page
      $("body").addClass("page-admin");
      Admin.actionShow();
    } else { // Main
      $("body").addClass("page-main");
      TopicList.actionList();
    }
  }

  addInlineEditors() {
    this.logStart("Adding inline editors");
    var elems = $("[data-editable]");
    for (var i = 0; i < elems.length; i++) {
      var elem = $(elems[i]);
      if (!elem.data("editor") && !elem.hasClass("editor")) {
        var editor = new InlineEditor(elem, this.getContent.bind(this), this.saveContent.bind(this), this.getObject.bind(this));
        elem.data("editor", editor);
      }
    }
    this.logEnd("Adding inline editors");
  }

  // Get content
  getContent(elem, raw) {
    return elem.data("content");
  }

  // Returns the elem parent object
  getObject(elem) {
    if (elem.data("object")) {
      return elem;
    } else {
      return elem.parents("[data-object]");
    }
  }

  // Save content
  saveContent(elem, content, cb) {
    if (!cb) cb = false;
    var delete_object;
    if (elem.data("deletable") && content == null) { // Its a delete request
      delete_object = true;
    } else {
      delete_object = false;
    }

    var object = this.getObject(elem);
    var parts = object.data("object").split(":");
    var type = parts[0], id = parts[1];

    // An edit is a new signed version of the same record; a delete is a signed
    // tombstone. Both go through the merge file and can only ever touch this
    // one item (never another user's, never another item of ours).
    var onDone = (res) => {
      if (res) {
        if (delete_object) { // Delete
          if (cb) cb(true);
          elem.fancySlideUp();
        } else { // Update
          // The write already succeeded. Closing the editor must not
          // depend on a database reply that can be lost on disconnect.
          this.refreshForum(type === "Comment" ? "comments" : this.forum_views.topic ? "topic" : "topics");
          if (cb) cb(true);
        }
      } else {
        if (cb) cb(false);
      }
    };

    if (type === "Topic") {
      var topic_id = parseInt(id.split("_")[0]);
      var changes = {};
      if (!delete_object) changes[elem.data("editable")] = content;
      User.editRecordById("topics", "topic_id", topic_id, changes, delete_object, onDone);
    } else if (type === "Comment") {
      var comment_uri = id.split("@")[0];
      var comment_id = parseInt(comment_uri.split("_")[0]);
      var changes = {};
      if (!delete_object) changes[elem.data("editable")] = content;
      User.editRecordById("comments", "comment_id", comment_id, changes, delete_object, onDone);
    } else {
      if (cb) cb(false);
    }
  }

  // Incoming request from EpixNet API
  onRequest(cmd, message) {
    if (cmd === "setSiteInfo") { // Site updated
      this.actionSetSiteInfo(message);
    } else if (cmd === "setAnnouncerInfo") {
      // Ignore announcer updates silently
    } else {
      this.log("Unknown command", cmd);
    }
  }

  writePublish(inner_path, data, cb) {
    this.cmd("fileWrite", [inner_path, data], (res) => {
      if (res !== "ok") { // fileWrite failed
        this.cmd("wrapperNotification", ["error", "File write error: " + (res.error || res)]);
        cb(false);
        return false;
      }

      this.cmd("sitePublish", {"inner_path": inner_path}, function(res) {
        if (res === "ok") {
          cb(true);
        } else {
          cb(res);
        }
      });
    });
  }

  // Show/hide admin link based on user role, update report badge
  updateAdminLink() {
    if (Moderation.isAdmin()) {
      $(".admin-link").css("display", "block");
      // Count reported items (unique target URIs)
      var count = Object.keys(Moderation.reported_topics).length + Object.keys(Moderation.reported_comments).length;
      var badge = $(".report-badge");
      if (count > 0) {
        badge.text(count).css("display", "inline-block");
      } else {
        badge.css("display", "none");
      }
    } else {
      $(".admin-link").css("display", "none");
    }
  }

  // Siteinfo changed
  actionSetSiteInfo(res) {
    var site_info = res.params;
    // A socket catching up after dropped events can receive an "updated"
    // snapshot for every xite. Keep the forum's identity and settings.
    if (!this.isForumInfo(site_info)) return;
    var oldRole = User.role;
    var oldSticky = this.site_info.content?.settings?.topic_sticky_uris;
    this.setSiteinfo(site_info);
    User.updateRole();
    this.updateAdminLink();
    this.noteSync(site_info);
    var sticky = this.site_info.content?.settings?.topic_sticky_uris;
    if (oldRole !== User.role || JSON.stringify(oldSticky) !== JSON.stringify(sticky)) {
      TopicList.updatePins();
      this.redrawForum();
    }
    if (["file_done", "file_deleted"].includes(site_info.event?.[0])) {
      var changed_file = site_info.event[1];
      if (typeof changed_file !== "string") return;
      if (site_info.event[0] === "file_done") ImageRecovery.fileDone(site_info.address, changed_file);
      // Reload admin settings when admin data changes
      if (changed_file.match(/data\/admin\//)) {
        Moderation.loadAdminSettings(() => {
          User.updateRole();
          this.updateAdminLink();
          TopicList.updatePins();
          if ($("body").hasClass("page-admin")) {
            Admin.loadRoles();
            Admin.loadReportedContent();
          }
          this.redrawForum();
        });
      } else if (/^data\/users\/[^/]+\/(data|reports)\.json$/.test(changed_file)) {
        // Reload moderation reports when user data changes
        Moderation.loadReports();
      }
    }
  }

  reportsChanged() {
    this.updateAdminLink();
    if ($("body").hasClass("page-admin")) Admin.loadReportedContent();
    this.redrawForum();
  }

  isForumInfo(info) {
    return !!(this.site_address && info && (!info.address || info.address === this.site_address));
  }

  // One subscription per visible result set. Replacing the search, sort or
  // page size retires its old listener and any outstanding response.
  watchForum(name, query, render) {
    this.forum_views[name]?.watch.unsubscribe();
    var view = this.forum_views[name] = {};
    view.watch = this.watchDbQuery(query, null, (rows, isCurrent) => {
      // Pins and moderation live outside the topic and comment tables.
      // Reuse the current rows when those settings change.
      view.redraw = () => {
        if (isCurrent()) render(rows);
      };
      view.redraw();
    }, {
      matches: info => {
        if (!this.isForumInfo(info)) return false;
        var [kind, path] = info.event;
        if (kind !== "file_done" && kind !== "file_deleted") return true;
        if (/^data\/admin\/|\/reports\.json$/.test(path)) return false;
        if (name === "comments") return !/\/(topics|topic_votes)\.json$/.test(path);
        if (name === "topic") return !/\/(comments|comment_votes)\.json$/.test(path);
        return !/\/comment_votes\.json$/.test(path);
      },
      onError: error => this.log("DB query error:", error),
    });
  }

  refreshForum(name) {
    this.forum_views[name]?.watch.refresh();
  }

  redrawForum() {
    for (let view of Object.values(this.forum_views)) view.redraw?.();
  }

  stopForumViews() {
    window.SharedFiles?.cancelAttachments?.(document);
    for (let view of Object.values(this.forum_views)) view.watch.unsubscribe();
    this.forum_views = {};
  }

  // A new pass can spend a while finding peers. Once files arrive,
  // allow for gaps between batches. The list refreshes as usual.
  noteSync(site_info) {
    if (!site_info || !site_info.event) return;
    var [kind, path] = site_info.event;
    if (kind !== "file_done" && kind !== "file_added") return;
    if (typeof path !== "string" || !/^data\/(users|admin)\//.test(path)) return;
    this.waitForTopics(kind === "file_added" ? 120000 : 60000);
  }

  waitForTopics(delay) {
    if (this.sync_timer !== null) clearTimeout(this.sync_timer);
    this.sync_timer = setTimeout(() => {
      this.sync_timer = null;
      if (this.forum_views.topics && $(".message-big").is(":visible")) {
        this.forum_views.topics.redraw?.();
      }
    }, delay);
  }

  syncedRecently() {
    return this.sync_timer != null;
  }

  setSiteinfo(site_info) {
    var changedPath = ["file_done", "file_deleted"].includes(site_info?.event?.[0]) ? site_info.event[1] : null;
    // Progress events (a clone or the user-content sync) arrive as
    // setSiteInfo too, and older nodes send them without the identity fields
    // and with a bare `content`. Replacing the stored info with one of those
    // logged the visitor out mid-sync and dropped the admin settings. Merge
    // over what we already know; a full site info overrides everything.
    if (this.site_info && site_info) {
      var merged = Object.assign({}, this.site_info, site_info);
      // A new certificate without a directory falls back to its own address.
      if (merged.cert_user_id !== this.site_info.cert_user_id || merged.auth_address !== this.site_info.auth_address) {
        window.SharedFiles?.cancelAttachments?.(document);
        merged.xid_directory = site_info.xid_directory;
      }
      if (site_info.content && !site_info.content.settings && this.site_info.content?.settings) {
        merged.content = this.site_info.content;
      }
      site_info = merged;
    }
    this.site_info = site_info;
    // Ignore progress events before the first siteInfo response.
    if (this.site_address) User.updateMyVotes(changedPath);
    User.checkCert();
  }

  // Keep the public total on the score so a late vote response or account
  // change can update existing rows without another topic or comment query.
  renderScore(score, type, uri, total) {
    var mine = type === "topic" ? User.my_topic_votes : User.my_comment_votes;
    var active = !!mine[uri];
    score.data("vote", {type, uri, total}).toggleClass("active", active);
    $(".score-inactive .score-num", score).text(active ? total - 1 : total);
    $(".score-active .score-num", score).text(active ? total : total + 1);
  }

  refreshScores() {
    $(".score").each((_, element) => {
      var score = $(element);
      var vote = score.data("vote");
      if (vote) this.renderScore(score, vote.type, vote.uri, vote.total);
    });
  }

  checkVersion(version) {
    if (!version) return;
    var min = this.MIN_VERSION.split(".").map(Number);
    var cur = version.split(".").map(Number);
    for (var i = 0; i < Math.max(min.length, cur.length); i++) {
      var m = min[i] || 0;
      var c = cur[i] || 0;
      if (c > m) return;
      if (c < m) {
        this.cmd("wrapperNotification", ["error", "EpixTalk requires EpixNet " + this.MIN_VERSION + " or newer. You are running " + version + ". Please update your EpixNet client."]);
        return;
      }
    }
  }

  autoExpand(elem) {
    var editor = elem[0];
    // Autoexpand
    if (elem.height() > 0) elem.height(1);

    elem.on("input", function() {
      if (editor.scrollHeight > elem.height()) {
        var old_height = elem.height();
        elem.height(1);
        var new_height = editor.scrollHeight;
        new_height += parseFloat(elem.css("borderTopWidth"));
        new_height += parseFloat(elem.css("borderBottomWidth"));
        new_height -= parseFloat(elem.css("paddingTop"));
        new_height -= parseFloat(elem.css("paddingBottom"));

        var min_height = parseFloat(elem.css("lineHeight")) * 2; // 2 line minimum
        if (new_height < min_height) new_height = min_height + 4;

        elem.height(new_height - 4);
      }
    });
    if (elem.height() > 0) elem.trigger("input");
    else elem.height("48px");
  }
}

window.Page = new EpixTalk();
})();
