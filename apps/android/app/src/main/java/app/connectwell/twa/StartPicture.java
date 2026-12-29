package app.connectwell.twa;

import android.app.Activity;
import android.app.Application.ActivityLifecycleCallbacks;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.widget.ImageView;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.google.androidbrowserhelper.trusted.LauncherActivity;

import java.io.File;

/**
 * The start picture is the symbol alone. The library's launcher activity shows it
 * first, then Chrome shows it while the page loads, then the page draws the same
 * symbol (#loading in public/index.html). Four things the library leaves to us:
 *
 * Permission. Chrome from version 152 takes the picture only from an app that has
 * been given permission to read it, and Android does not count an app's own files
 * as given. Without it an empty page shows until ours is there. (The library does
 * this itself from 2.8.0.)
 *
 * The symbol's place. The page sits between the status and navigation bars. The
 * launcher activity centres the picture in the whole window, bars included, and so
 * does Chrome from version 142 on Android 11 and newer. There the picture itself is
 * moved to the middle of the page (StartSymbol). Before Android 11 Chrome stays
 * between the bars, so only the launcher activity has to do the same.
 *
 * The symbol's colour. Chrome gets the picture as a file, which the library writes
 * once per update of the app. After the phone changed between light and dark,
 * Chrome would show the symbol in the background's own colour.
 *
 * The clock's colour. It would stay white on the light background.
 *
 * All this is done from outside the activity because a launcher activity of our
 * own would have another name, and phones drop the Home screen icon of a name that
 * is gone. It relies on how androidbrowserhelper 2.7.4 works; look again after
 * updating it.
 */
final class StartPicture implements ActivityLifecycleCallbacks {
    private static final boolean CHROME_BEHIND_BARS = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;

    /** The bars around the page, as far as the picture has to make up for them. */
    static Insets bars = Insets.NONE;

    /** Before the launcher activity makes its picture. */
    @Override
    public void onActivityCreated(@NonNull Activity activity, @Nullable Bundle state) {
        if (!(activity instanceof LauncherActivity)) return;
        Configuration phone = activity.getResources().getConfiguration();
        boolean dark = (phone.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        Window window = activity.getWindow();
        WindowInsetsControllerCompat icons = WindowCompat.getInsetsController(window, window.getDecorView());
        icons.setAppearanceLightStatusBars(!dark);
        icons.setAppearanceLightNavigationBars(!dark);
        if (CHROME_BEHIND_BARS) {
            bars = Insets.toCompatInsets(activity.getWindowManager().getCurrentWindowMetrics().getWindowInsets()
                    .getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()));
        }
        giveOurselvesThePicture(activity);
        String look = (dark ? "dark" : "light") + "/" + phone.densityDpi + "/" + bars;
        SharedPreferences library = activity.getSharedPreferences("splashImagePrefs", Context.MODE_PRIVATE);
        if (look.equals(library.getString("look", null))) return;
        // Without the time of the last update the library writes the file again.
        library.edit().remove("lastUpdateTime").putString("look", look).apply();
    }

    private static void giveOurselvesThePicture(Context context) {
        // Where the library keeps it; res/xml/filepaths.xml shares that folder.
        File file = new File(new File(context.getFilesDir(), "twa_splash"), "splash_image.png");
        Uri picture = FileProvider.getUriForFile(context, context.getString(R.string.providerAuthority), file);
        // "Persistable", because Android skips a plain permission for one's own file.
        context.grantUriPermission(context.getPackageName(), picture,
                Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
    }

    /** With the picture in place, before it is drawn. */
    @Override
    public void onActivityStarted(@NonNull Activity activity) {
        if (CHROME_BEHIND_BARS || !(activity instanceof LauncherActivity)) return;
        ImageView picture = pictureIn(activity.findViewById(android.R.id.content));
        if (picture == null) return;
        ViewCompat.setOnApplyWindowInsetsListener(picture, (view, insets) -> {
            Insets edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(edges.left, edges.top, edges.right, edges.bottom);
            return insets;
        });
    }

    /** The library puts it inside the layouts that colour the bars. */
    @Nullable
    private static ImageView pictureIn(View view) {
        if (view instanceof ImageView) return (ImageView) view;
        if (!(view instanceof ViewGroup)) return null;
        ViewGroup group = (ViewGroup) view;
        for (int i = 0; i < group.getChildCount(); i++) {
            ImageView found = pictureIn(group.getChildAt(i));
            if (found != null) return found;
        }
        return null;
    }

    @Override public void onActivityResumed(@NonNull Activity activity) { }
    @Override public void onActivityPaused(@NonNull Activity activity) { }
    @Override public void onActivityStopped(@NonNull Activity activity) { }
    @Override public void onActivitySaveInstanceState(@NonNull Activity activity, @NonNull Bundle state) { }
    @Override public void onActivityDestroyed(@NonNull Activity activity) { }
}
