package app.connectwell.twa;

import android.content.res.Resources;
import android.graphics.Rect;
import android.graphics.drawable.DrawableWrapper;
import android.util.AttributeSet;

import androidx.annotation.Keep;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.graphics.Insets;

import org.xmlpull.v1.XmlPullParser;

/**
 * The symbol with empty space on one side, so that a window that centres the
 * picture has the symbol in the middle of the page (see StartPicture). Android
 * makes it from res/drawable/start_picture.xml, which holds the name of this class.
 *
 * Not an InsetDrawable: that one takes its numbers for dp when it comes from a
 * file, and Android would keep the first one after the bars changed.
 */
@Keep
public final class StartSymbol extends DrawableWrapper {
    private final Rect space = new Rect();

    public StartSymbol() {
        super(null);
        Insets bars = StartPicture.bars;
        space.left = Math.max(bars.left - bars.right, 0);
        space.right = Math.max(bars.right - bars.left, 0);
        space.top = Math.max(bars.top - bars.bottom, 0);
        space.bottom = Math.max(bars.bottom - bars.top, 0);
    }

    @Override
    public void inflate(@NonNull Resources resources, @NonNull XmlPullParser parser,
            @NonNull AttributeSet attributes, @Nullable Resources.Theme theme) {
        setDrawable(resources.getDrawable(R.drawable.splash, theme));
    }

    @Override
    public int getIntrinsicWidth() {
        return super.getIntrinsicWidth() + space.left + space.right;
    }

    @Override
    public int getIntrinsicHeight() {
        return super.getIntrinsicHeight() + space.top + space.bottom;
    }

    @Override
    protected void onBoundsChange(@NonNull Rect bounds) {
        getDrawable().setBounds(bounds.left + space.left, bounds.top + space.top,
                bounds.right - space.right, bounds.bottom - space.bottom);
    }
}
