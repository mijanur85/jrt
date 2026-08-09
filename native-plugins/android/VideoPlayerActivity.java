package com.neogallery.app;

import android.app.Activity;
import android.graphics.Color;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.MediaController;
import android.widget.Toast;
import android.widget.VideoView;

/**
 * Fullscreen native video player.
 *
 * WHY THIS EXISTS: Capacitor's <video src> (via convertFileSrc / the local
 * WebView file server) is a documented, long-standing Capacitor bug on
 * Android -- the WebView's HTTP Range-request handling for large local
 * video files is unreliable and frequently fails outright
 * (net::ERR_FAILED), even though the exact same file loads fine as an
 * <img>. See ionic-team/capacitor issues #6021, #6622, #7007.
 *
 * The fix is to not route video playback through the WebView at all.
 * android.widget.VideoView wraps the platform's native MediaPlayer, which
 * plays local/content:// media directly -- the same underlying playback
 * path every native Android gallery app (including Google Photos) uses.
 * This sidesteps the WebView bug completely instead of working around it.
 */
public class VideoPlayerActivity extends Activity {

    public static final String EXTRA_VIDEO_URI = "video_uri";
    public static final String EXTRA_TITLE = "video_title";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Fullscreen, immersive, black background -- matches how a video
        // player should look, independent of the app's web UI theme.
        getWindow().setFlags(
            WindowManager.LayoutParams.FLAG_FULLSCREEN,
            WindowManager.LayoutParams.FLAG_FULLSCREEN
        );
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            getWindow().setDecorFitsSystemWindows(false);
        }

        String uriString = getIntent().getStringExtra(EXTRA_VIDEO_URI);
        if (uriString == null || uriString.isEmpty()) {
            Toast.makeText(this, "No video to play", Toast.LENGTH_SHORT).show();
            finish();
            return;
        }
        Uri videoUri = Uri.parse(uriString);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        root.setLayoutParams(new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ));

        VideoView videoView = new VideoView(this);
        FrameLayout.LayoutParams videoParams = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER
        );
        videoView.setLayoutParams(videoParams);
        root.addView(videoView);
        setContentView(root);

        // Standard play/pause/seek scrubber -- tap the screen to show/hide it.
        MediaController controller = new MediaController(this) {
            @Override
            public void hide() {
                // Keep controls reachable; only the system bars auto-hide.
                super.hide();
            }
        };
        controller.setAnchorView(videoView);
        videoView.setMediaController(controller);
        videoView.setVideoURI(videoUri);

        videoView.setOnPreparedListener(MediaPlayer::start);

        videoView.setOnErrorListener((mp, what, extra) -> {
            Toast.makeText(VideoPlayerActivity.this, "Could not play this video", Toast.LENGTH_SHORT).show();
            finish();
            return true;
        });

        videoView.setOnCompletionListener(mp -> finish());

        root.setOnClickListener(v -> {
            if (controller.isShowing()) {
                controller.hide();
            } else {
                controller.show();
            }
        });
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
    }
}
