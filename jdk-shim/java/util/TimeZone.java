/*
 * Copyright (c) 1996, 2024, Oracle and/or its affiliates. All rights reserved.
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation.  Oracle designates this
 * particular file as subject to the "Classpath" exception as provided
 * by Oracle in the LICENSE file that accompanied this code.
 *
 * This code is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
 * version 2 for more details (a copy is included in the LICENSE file that
 * accompanied this code).
 *
 * You should have received a copy of the GNU General Public License version
 * 2 along with this work; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA.
 *
 * Please contact Oracle, 500 Oracle Parkway, Redwood Shores, CA 94065 USA
 * or visit www.oracle.com if you need additional information or have any
 * questions.
 */

package java.util;

import java.io.Serializable;
import java.time.ZoneId;
import java.time.ZoneOffset;

/**
 * 199xVM: the VM has no time zone database (lib/tzdb.dat), so this class is
 * not the JDK's: the only zones are UTC and GMT, and an ID the database would
 * be asked for gives GMT, as the JDK does for an ID it cannot understand. The
 * members that do not depend on the zone database are the JDK's.
 */
public class TimeZone implements Serializable, Cloneable {
    public static final int SHORT = 0;
    public static final int LONG = 1;
    private String ID;
    private transient ZoneId zoneId;

    public TimeZone() {
        this("UTC");
    }

    protected TimeZone(String id) {
        this.ID = (id == null) ? "UTC" : id;
    }

    public static TimeZone getTimeZone(String ID) {
        return new TimeZone(ID.equals("UTC") ? "UTC" : "GMT");
    }

    public static TimeZone getTimeZone(ZoneId zoneId) {
        String tzid = zoneId.getId(); // throws an NPE if null
        if (zoneId instanceof ZoneOffset zo && zo.getTotalSeconds() == 0) {
            tzid = "UTC";
        }
        return getTimeZone(tzid);
    }

    public static TimeZone getDefault() {
        return (TimeZone) getDefaultRef().clone();
    }

    static TimeZone getDefaultRef() {
        return DEFAULT;
    }

    private static final TimeZone DEFAULT = new TimeZone("UTC");

    public static synchronized String[] getAvailableIDs() {
        return new String[] { "GMT", "UTC" };
    }

    public String getID() {
        return ID;
    }

    public void setID(String ID) {
        this.ID = (ID == null) ? "UTC" : ID;
        zoneId = null;
    }

    public String getDisplayName(boolean daylight, int style, Locale locale) {
        return ID;
    }

    public String getDisplayName() {
        return ID;
    }

    public int getOffset(int era, int year, int month, int day,
                         int dayOfWeek, int milliseconds) {
        return 0;
    }

    public int getOffset(long date) {
        if (inDaylightTime(new Date(date))) {
            return getRawOffset() + getDSTSavings();
        }
        return getRawOffset();
    }

    int getOffsets(long date, int[] offsets) {
        int rawoffset = getRawOffset();
        int dstoffset = 0;
        if (inDaylightTime(new Date(date))) {
            dstoffset = getDSTSavings();
        }
        if (offsets != null) {
            offsets[0] = rawoffset;
            offsets[1] = dstoffset;
        }
        return rawoffset + dstoffset;
    }

    public void setRawOffset(int offsetMillis) {
        throw new UnsupportedOperationException("no time zone database");
    }

    public int getRawOffset() {
        return 0;
    }

    public int getDSTSavings() {
        if (useDaylightTime()) {
            return 3600000;
        }
        return 0;
    }

    public boolean useDaylightTime() {
        return false;
    }

    public boolean observesDaylightTime() {
        return useDaylightTime() || inDaylightTime(new Date());
    }

    public boolean inDaylightTime(Date date) {
        return false;
    }

    public ZoneId toZoneId() {
        ZoneId zId = zoneId;
        if (zId == null) {
            zoneId = zId = ZoneId.of(getID());
        }
        return zId;
    }

    public boolean hasSameRules(TimeZone other) {
        return other != null && getRawOffset() == other.getRawOffset() &&
            useDaylightTime() == other.useDaylightTime();
    }

    @Override
    public Object clone() {
        try {
            return super.clone();
        } catch (CloneNotSupportedException e) {
            throw new InternalError(e);
        }
    }

    static final TimeZone NO_TIMEZONE = null;
}
